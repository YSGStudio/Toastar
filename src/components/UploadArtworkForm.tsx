"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  detectArtworkType,
  FILE_ACCEPT,
  FILE_TOO_LARGE_MESSAGE,
  MAX_FILE_BYTES,
  MAX_FILE_MB,
  TYPE_ICONS,
  TYPE_LABELS,
  type UploadedArtworkType,
} from "@/lib/artworkTypes";
import { ARTWORK_BUCKET } from "@/lib/storagePaths";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import type { TitlePreset } from "@/types/database";

const MODE_LABELS = { file: "파일", link: "링크" } as const;
type UploadMode = keyof typeof MODE_LABELS;

function generateImageThumbnail(file: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const maxDim = 480;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.85);
      URL.revokeObjectURL(url);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function generateVideoThumbnail(file: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.onloadeddata = () => {
      video.currentTime = Math.min(1, (video.duration || 1) * 0.1);
    };
    video.onseeked = () => {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.85);
      URL.revokeObjectURL(url);
    };
    video.onerror = () => resolve(null);
  });
}

/**
 * PDF 첫 페이지를 그려 미리보기 이미지를 만든다.
 * pdf.js는 무거워서(수 MB) 실제로 PDF를 고른 순간에만 내려받도록 동적으로 불러온다.
 */
async function generatePdfThumbnail(file: File): Promise<Blob | null> {
  try {
    const pdfjs = await import("pdfjs-dist");
    // 워커는 번들러가 함께 내보내도록 상대 URL로 지정한다(외부 CDN에 의존하지 않는다).
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/build/pdf.worker.min.mjs",
      import.meta.url,
    ).toString();

    const loadingTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
    const doc = await loadingTask.promise;
    const page = await doc.getPage(1);

    const maxDim = 480;
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: Math.min(1, maxDim / Math.max(base.width, base.height)),
    });

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);

    // PDF는 배경이 투명할 수 있다. JPEG는 투명도를 검게 채우므로 흰 바탕을 깔아 준다.
    await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );

    // 워커를 정리하지 않으면 여러 번 올릴 때 워커가 계속 쌓인다.
    await loadingTask.destroy();
    return blob;
  } catch {
    // 썸네일은 부가 기능이라 실패해도 업로드 자체는 막지 않는다(카드에 📄 아이콘이 뜬다).
    return null;
  }
}

/** 서버에 JSON을 보낸다. 실패하면 학생에게 보여 줄 문구를 담아 던진다. */
async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error("인터넷 연결을 확인하고 다시 시도해 주세요.");
  });
  // 서버가 JSON이 아닌 오류 화면을 돌려줄 수도 있다.
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error ?? `업로드에 실패했습니다. (오류 ${res.status})`);
  return data;
}

function generateThumbnail(file: File, type: UploadedArtworkType): Promise<Blob | null> {
  if (type === "image") return generateImageThumbnail(file);
  if (type === "video") return generateVideoThumbnail(file);
  if (type === "pdf") return generatePdfThumbnail(file);
  return Promise.resolve(null);
}

/**
 * 파일을 저장소로 직접 올리고 작품 id를 돌려준다.
 * Vercel 함수는 본문을 4.5MB까지만 받으므로 파일을 우리 서버로 보내면 안 된다.
 */
async function uploadFile(
  file: File,
  type: UploadedArtworkType,
  text: Record<string, string>,
): Promise<string> {
  const ticket = await postJson("/api/artworks/upload-url", {
    ...text,
    fileName: file.name,
    fileType: file.type,
    fileSize: file.size,
  });

  const bucket = createSupabaseBrowserClient().storage.from(ARTWORK_BUCKET);
  // PDF는 브라우저에서 바로 열람할 수 있도록 형식을 명시한다(기기에 따라 비어 있을 수 있다).
  const body = type === "pdf" ? new Blob([file], { type: "application/pdf" }) : file;
  const { error } = await bucket.uploadToSignedUrl(ticket.file.path, ticket.file.token, body);
  if (error) {
    throw new Error(
      /maximum allowed size/i.test(error.message)
        ? FILE_TOO_LARGE_MESSAGE
        : `파일을 올리지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요. (${error.message})`,
    );
  }

  const thumbnail = ticket.thumbnail ? await generateThumbnail(file, type) : null;
  if (thumbnail) {
    // 썸네일은 부가 기능이라 실패해도 업로드를 막지 않는다.
    await bucket.uploadToSignedUrl(ticket.thumbnail.path, ticket.thumbnail.token, thumbnail);
  }

  return ticket.artworkId;
}

export function UploadArtworkForm({ onUploaded }: { onUploaded: () => void }) {
  const router = useRouter();
  const [mode, setMode] = useState<UploadMode>("file");
  const [titlePresets, setTitlePresets] = useState<TitlePreset[] | null>(null);
  const [title, setTitle] = useState("");
  const [aiHelpDescription, setAiHelpDescription] = useState("");
  const [selfDescription, setSelfDescription] = useState("");
  const [file, setFile] = useState<File | null>(null);
  // 파일을 고르는 순간 형식을 자동으로 판별한다(학생이 형식을 직접 고를 필요가 없다).
  const [detectedType, setDetectedType] = useState<UploadedArtworkType | null>(null);
  const [linkUrl, setLinkUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    fetch("/api/title-presets")
      .then((res) => (res.ok ? res.json() : { titlePresets: [] }))
      .then((data) => setTitlePresets(data.titlePresets ?? []))
      .catch(() => setTitlePresets([]));
  }, []);

  function handleFileChange(selected: File | null) {
    setError(null);
    if (!selected) {
      setFile(null);
      setDetectedType(null);
      return;
    }
    const detected = detectArtworkType(selected);
    if (!detected) {
      setFile(null);
      setDetectedType(null);
      setError("이미지·동영상·오디오·PDF 파일만 올릴 수 있어요.");
      return;
    }
    if (selected.size > MAX_FILE_BYTES) {
      setFile(null);
      setDetectedType(null);
      setError(FILE_TOO_LARGE_MESSAGE);
      return;
    }
    setFile(selected);
    setDetectedType(detected);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (!title) {
        setError("제목을 선택해 주세요.");
        return;
      }

      const text = { title, aiHelpDescription, selfDescription };
      if (mode === "link") {
        await postJson("/api/artworks", { ...text, type: "link", linkUrl });
      } else if (file && detectedType) {
        const artworkId = await uploadFile(file, detectedType, text);
        await postJson("/api/artworks", { ...text, type: "file", artworkId });
      } else {
        setError("파일을 선택해 주세요.");
        return;
      }
      setTitle("");
      setAiHelpDescription("");
      setSelfDescription("");
      setFile(null);
      setDetectedType(null);
      setLinkUrl("");
      onUploaded();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "업로드에 실패했습니다.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 rounded-2xl bg-white p-5 shadow-sm">
      <h2 className="text-base font-bold">작품 올리기</h2>

      <div className="flex gap-1 rounded-full bg-zinc-100 p-1 text-xs">
        {(Object.keys(MODE_LABELS) as UploadMode[]).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              setMode(m);
              setError(null);
              setFile(null);
              setDetectedType(null);
            }}
            className={`flex-1 rounded-full py-1.5 font-medium ${
              mode === m ? "bg-white shadow text-[#6C5CE7]" : "text-zinc-500"
            }`}
          >
            {MODE_LABELS[m]}
          </button>
        ))}
      </div>

      <select
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        required
        className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm"
      >
        <option value="" disabled>
          {titlePresets === null
            ? "제목 불러오는 중..."
            : titlePresets.length === 0
              ? "선생님이 아직 제목을 등록하지 않았어요"
              : "제목을 선택하세요"}
        </option>
        {(titlePresets ?? []).map((p) => (
          <option key={p.id} value={p.title}>
            {p.title}
          </option>
        ))}
      </select>

      <label className="block text-xs font-medium text-zinc-500">
        AI의 도움을 받은 점
        <textarea
          placeholder="생성형 AI로부터 어떤 도움을 받았는지 정직하게 적어주세요 (선택)"
          value={aiHelpDescription}
          onChange={(e) => setAiHelpDescription(e.target.value)}
          rows={2}
          className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm"
        />
      </label>
      <label className="block text-xs font-medium text-zinc-500">
        내가 스스로 한 점
        <textarea
          placeholder="내가 직접 생각하고 만든 부분을 적어주세요 (선택)"
          value={selfDescription}
          onChange={(e) => setSelfDescription(e.target.value)}
          rows={2}
          className="mt-1 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm"
        />
      </label>

      {mode === "link" ? (
        <input
          key="link-input"
          type="url"
          placeholder="https://..."
          value={linkUrl}
          onChange={(e) => setLinkUrl(e.target.value)}
          required
          className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm"
        />
      ) : (
        <div className="space-y-1.5">
          <input
            key="file-input"
            type="file"
            accept={FILE_ACCEPT}
            onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
            required
            className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm"
          />
          {detectedType ? (
            <p className="flex items-center gap-1 text-xs font-medium text-[#6C5CE7]">
              <span>{TYPE_ICONS[detectedType]}</span>
              {TYPE_LABELS[detectedType]} 자료로 올라가요
            </p>
          ) : (
            <p className="text-xs text-zinc-400">이미지·동영상·오디오·PDF를 {MAX_FILE_MB}MB까지 올릴 수 있어요.</p>
          )}
        </div>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}
      <button
        type="submit"
        disabled={loading}
        className="w-full rounded-md bg-[#6C5CE7] py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {loading ? "업로드 중..." : "업로드"}
      </button>
    </form>
  );
}
