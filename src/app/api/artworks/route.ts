import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, getScopedSupabaseClient } from "@/lib/auth/session";
import { fetchArtworkList } from "@/lib/artworks";
import { ARTWORK_BUCKET, artworkFolderPath, artworkThumbnailPath } from "@/lib/storagePaths";
import { fetchLinkPreviewImage } from "@/lib/ogImage";
import { checkCanUpload, readArtworkText } from "@/lib/artworkUpload";
import { detectArtworkType, FILE_TOO_LARGE_MESSAGE, MAX_FILE_BYTES } from "@/lib/artworkTypes";
import type { ArtworkType } from "@/types/database";

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });

  const scope = (req.nextUrl.searchParams.get("scope") ?? "latest") as "latest" | "archive" | "mine";
  const periodId = req.nextUrl.searchParams.get("periodId");

  if (scope === "archive" && !periodId) {
    return NextResponse.json({ error: "periodId가 필요합니다." }, { status: 400 });
  }
  if (scope === "mine" && user.role !== "student") {
    return NextResponse.json({ error: "학생만 접근할 수 있습니다." }, { status: 403 });
  }

  const artworks = await fetchArtworkList(user, { scope, periodId });
  return NextResponse.json({ artworks });
}

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * 작품을 등록한다. 파일 작품은 /api/artworks/upload-url 에서 받은 주소로 파일을 먼저 올린 뒤
 * artworkId 만 보낸다. 파일의 형식과 크기는 저장소에 실제로 올라온 것을 보고 판정한다.
 */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user || user.role !== "student") {
    return NextResponse.json({ error: "학생만 작품을 업로드할 수 있습니다." }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  if (!body) {
    // 배포 전에 열어 둔 화면은 예전 방식(파일째 전송)으로 보낸다.
    return NextResponse.json(
      { error: "화면을 새로고침한 뒤 다시 올려 주세요." },
      { status: 400 },
    );
  }

  const text = readArtworkText(body);
  const isLink = body.type === "link";
  const linkUrl = String(body.linkUrl ?? "").trim();

  if (isLink && !linkUrl) {
    return NextResponse.json({ error: "링크 주소를 입력해 주세요." }, { status: 400 });
  }
  if (!isLink && !UUID_PATTERN.test(String(body.artworkId ?? ""))) {
    return NextResponse.json({ error: "파일을 첨부해 주세요." }, { status: 400 });
  }

  const client = await getScopedSupabaseClient(user);
  const bucket = client.storage.from(ARTWORK_BUCKET);
  const artworkId = isLink ? randomUUID() : String(body.artworkId).toLowerCase();
  const ids = { classId: user.classId, studentId: user.studentId, artworkId };

  let type: ArtworkType = "link";
  let filePath = linkUrl;
  let thumbnailPath: string | null = null;
  let uploadedPaths: string[] = [];

  if (!isLink) {
    // 이미 등록된 작품이면 여기서 끝낸다. 아래의 파일 정리가 등록된 작품의 파일을 지우면 안 된다.
    const { data: registered, error: lookupError } = await client
      .from("artworks")
      .select("id")
      .eq("id", artworkId)
      .maybeSingle();
    if (lookupError) {
      return NextResponse.json({ error: lookupError.message }, { status: 400 });
    }
    if (registered) {
      return NextResponse.json({ error: "이번 기간에는 이미 작품을 올렸습니다." }, { status: 409 });
    }

    const folder = artworkFolderPath(ids);
    const { data: files } = await bucket.list(folder);
    const original = files?.find((f) => f.name.startsWith("original."));
    if (!original) {
      return NextResponse.json(
        { error: "파일이 올라가지 않았어요. 다시 시도해 주세요." },
        { status: 400 },
      );
    }
    uploadedPaths = files!.map((f) => `${folder}/${f.name}`);

    const detected = detectArtworkType({
      name: original.name,
      type: String(original.metadata?.mimetype ?? ""),
    });
    if (!detected || Number(original.metadata?.size) > MAX_FILE_BYTES) {
      await bucket.remove(uploadedPaths);
      return NextResponse.json(
        { error: detected ? FILE_TOO_LARGE_MESSAGE : "이미지·동영상·오디오·PDF 파일만 올릴 수 있어요." },
        { status: 400 },
      );
    }

    type = detected;
    filePath = `${folder}/${original.name}`;
    if (files!.some((f) => f.name === "thumbnail.jpg")) {
      thumbnailPath = artworkThumbnailPath(ids);
    } else if (type === "image") {
      thumbnailPath = filePath;
    }
  }

  const checked = await checkCanUpload(client, user, text);
  if (checked.error) {
    if (uploadedPaths.length > 0) await bucket.remove(uploadedPaths);
    return checked.error;
  }

  if (isLink) {
    const preview = await fetchLinkPreviewImage(linkUrl);
    if (preview) {
      thumbnailPath = artworkThumbnailPath(ids);
      const { error: thumbError } = await bucket.upload(thumbnailPath, preview.bytes, {
        contentType: preview.contentType,
        upsert: true,
      });
      if (thumbError) thumbnailPath = null;
    }
  }

  const { data: artwork, error: insertError } = await client
    .from("artworks")
    .insert({
      id: artworkId,
      class_id: user.classId,
      period_id: checked.periodId,
      student_id: user.studentId,
      type,
      file_path: filePath,
      thumbnail_path: thumbnailPath,
      title: text.title,
      ai_help_description: text.aiHelpDescription,
      self_description: text.selfDescription,
    })
    .select()
    .single();

  if (insertError) {
    return NextResponse.json({ error: insertError.message }, { status: 400 });
  }

  return NextResponse.json({ artwork });
}
