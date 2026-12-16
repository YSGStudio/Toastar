import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, getScopedSupabaseClient } from "@/lib/auth/session";
import { checkCanUpload, readArtworkText } from "@/lib/artworkUpload";
import { detectArtworkType, FILE_TOO_LARGE_MESSAGE, MAX_FILE_BYTES } from "@/lib/artworkTypes";
import { ARTWORK_BUCKET, artworkFilePath, artworkThumbnailPath } from "@/lib/storagePaths";

/**
 * 파일을 저장소로 직접 올릴 수 있는 일회용 주소를 내준다.
 * Vercel 함수는 본문을 4.5MB까지만 받으므로 파일은 서버를 거치지 않는다.
 * 파일을 다 올린 뒤 POST /api/artworks 를 불러야 작품이 등록된다.
 */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user || user.role !== "student") {
    return NextResponse.json({ error: "학생만 작품을 업로드할 수 있습니다." }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const fileName = String(body.fileName ?? "");
  const fileSize = Number(body.fileSize);

  if (!detectArtworkType({ name: fileName, type: String(body.fileType ?? "") })) {
    return NextResponse.json(
      { error: "이미지·동영상·오디오·PDF 파일만 올릴 수 있어요." },
      { status: 400 },
    );
  }
  if (!(fileSize > 0)) {
    return NextResponse.json({ error: "빈 파일은 올릴 수 없어요." }, { status: 400 });
  }
  if (fileSize > MAX_FILE_BYTES) {
    return NextResponse.json({ error: FILE_TOO_LARGE_MESSAGE }, { status: 400 });
  }

  const client = await getScopedSupabaseClient(user);
  const checked = await checkCanUpload(client, user, readArtworkText(body));
  if (checked.error) return checked.error;

  const artworkId = randomUUID();
  const ids = { classId: user.classId, studentId: user.studentId, artworkId };
  const bucket = client.storage.from(ARTWORK_BUCKET);
  const [file, thumbnail] = await Promise.all([
    bucket.createSignedUploadUrl(artworkFilePath({ ...ids, fileName })),
    bucket.createSignedUploadUrl(artworkThumbnailPath(ids)),
  ]);

  if (file.error) {
    return NextResponse.json({ error: `파일 업로드 실패: ${file.error.message}` }, { status: 400 });
  }

  return NextResponse.json({
    artworkId,
    file: { path: file.data.path, token: file.data.token },
    // 썸네일은 부가 기능이라 주소를 못 받아도 업로드를 막지 않는다.
    thumbnail: thumbnail.data
      ? { path: thumbnail.data.path, token: thumbnail.data.token }
      : null,
  });
}
