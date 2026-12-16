import { NextResponse } from "next/server";
import type { CurrentUser, getScopedSupabaseClient } from "@/lib/auth/session";
import { checkForAbusiveContent, flaggedContentMessage } from "@/lib/contentModeration";

type Client = Awaited<ReturnType<typeof getScopedSupabaseClient>>;
type Student = Extract<CurrentUser, { role: "student" }>;

export type ArtworkText = {
  title: string;
  aiHelpDescription: string | null;
  selfDescription: string | null;
};

export function readArtworkText(body: Record<string, unknown>): ArtworkText {
  return {
    title: String(body.title ?? "").trim(),
    aiHelpDescription: String(body.aiHelpDescription ?? "").trim() || null,
    selfDescription: String(body.selfDescription ?? "").trim() || null,
  };
}

/**
 * 학생이 지금 이 내용으로 작품을 올려도 되는지 확인한다.
 * 파일을 보내기 전(업로드 허가)과 작품을 등록할 때 모두 같은 검사를 한다.
 * 앞의 검사는 큰 파일을 헛되이 보내지 않게 하고, 뒤의 검사가 최종 판정이다.
 */
export async function checkCanUpload(
  client: Client,
  user: Student,
  text: ArtworkText,
): Promise<{ error: NextResponse; periodId?: undefined } | { error?: undefined; periodId: string }> {
  const fail = (error: string, status: number, code?: string) => ({
    error: NextResponse.json({ error, code }, { status }),
  });

  if (!text.title) return fail("제목을 선택해 주세요.", 400);

  // 제목 검증·비속어 검사·기간 조회는 서로 독립이므로 병렬로 실행한다 (OpenAI 검사가 가장 느리다).
  const combinedText = [text.aiHelpDescription, text.selfDescription].filter(Boolean).join("\n");
  const [{ data: titlePreset }, moderation, { data: currentPeriod }] = await Promise.all([
    client
      .from("title_presets")
      .select("id")
      .eq("class_id", user.classId)
      .eq("title", text.title)
      .maybeSingle(),
    combinedText
      ? checkForAbusiveContent(combinedText)
      : Promise.resolve({ flagged: false, reason: null }),
    client
      .from("periods")
      .select("id, phase")
      // 기간은 전교 공통이다. 진행 중인 기간은 하나뿐이다.
      .neq("phase", "closed")
      .maybeSingle(),
  ]);

  if (!titlePreset) return fail("선생님이 등록한 제목 중에서 선택해 주세요.", 400);
  if (moderation.flagged) return fail(flaggedContentMessage(moderation), 400, "CONTENT_FLAGGED");
  if (!currentPeriod) return fail("현재 진행 중인 게시 기간이 없습니다.", 400);
  // 게시 단계에서만 작품을 올릴 수 있다. 투표가 시작되면 게시는 마감된다.
  if (currentPeriod.phase !== "posting") {
    return fail("지금은 투표 기간이라 작품을 올릴 수 없어요.", 400, "POSTING_CLOSED");
  }

  const { data: existing } = await client
    .from("artworks")
    .select("id")
    .eq("student_id", user.studentId)
    .eq("period_id", currentPeriod.id)
    .maybeSingle();
  if (existing) return fail("이번 기간에는 이미 작품을 올렸습니다.", 409);

  return { periodId: currentPeriod.id };
}
