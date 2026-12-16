export const ARTWORK_BUCKET = process.env.NEXT_PUBLIC_ARTWORK_BUCKET || "artworks";

type ArtworkIds = { classId: string; studentId: string; artworkId: string };

export function artworkFolderPath({ classId, studentId, artworkId }: ArtworkIds) {
  return `${classId}/${studentId}/${artworkId}`;
}

export function artworkFilePath({ fileName, ...ids }: ArtworkIds & { fileName: string }) {
  // 저장소 경로에는 한글이나 특수문자를 쓸 수 없으므로 평범한 확장자만 그대로 쓴다.
  const ext = fileName.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() ?? "bin";
  return `${artworkFolderPath(ids)}/original.${ext}`;
}

export function artworkThumbnailPath(ids: ArtworkIds) {
  return `${artworkFolderPath(ids)}/thumbnail.jpg`;
}
