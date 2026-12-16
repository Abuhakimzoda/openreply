/**
 * AI replies to comments on chosen posts/reels.
 *
 * Posts are listed in lib/ai/comment-posts.json (or the env var
 * AI_COMMENT_POSTS_JSON with the same shape), keyed by the post's shortcode
 * (the part after /reel/ or /p/ in its link). For each new comment on such a
 * post, Gemini decides whether the comment asks about the post's news
 * ("rostanmi?", "qachondan?") and, if so, writes a short public reply based
 * only on the listed facts. Each reply is reported to Telegram when
 * TELEGRAM_NOTIFY_BOT_TOKEN and TELEGRAM_NOTIFY_CHAT_ID are set.
 */
import fileConfig from "./comment-posts.json";
import { callGemini } from "@/lib/ai/gemini-reply";
import { getRedisConnection } from "@/lib/queue/client";
import {
  getUserMedia,
  sendCommentReply,
  type InstagramContext,
} from "@/lib/instagram/provider";

type PostConfig = { label?: string; facts: string; source?: string };

function postConfigs(): Record<string, PostConfig> {
  const raw = process.env.AI_COMMENT_POSTS_JSON?.trim();
  if (raw) {
    try {
      return JSON.parse(raw) as Record<string, PostConfig>;
    } catch {
      console.error("[AI comments] AI_COMMENT_POSTS_JSON is not valid JSON");
    }
  }
  return fileConfig as Record<string, PostConfig>;
}

export function isAiCommentReplyEnabled(): boolean {
  return (
    Boolean(process.env.GEMINI_API_KEY?.trim()) &&
    process.env.AI_COMMENT_REPLY_ENABLED?.toLowerCase() !== "false" &&
    Object.keys(postConfigs()).length > 0
  );
}

function shortcodeOf(permalink?: string): string | null {
  const m = permalink?.match(/instagram\.com\/(?:[^/]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
  return m?.[1] ?? null;
}

const MEDIA_CACHE_TTL = 6 * 60 * 60;

async function shortcodeForMedia(
  context: InstagramContext,
  mediaIds: string[]
): Promise<string | null> {
  const redis = getRedisConnection();
  for (const id of mediaIds) {
    const cached = await redis.get(`ai:media-code:${id}`);
    if (cached) return cached === "-" ? null : cached;
  }
  const media = await getUserMedia({ context, limit: 50 });
  const pipe = redis.multi();
  for (const m of media) {
    pipe.set(`ai:media-code:${m.id}`, shortcodeOf(m.permalink) ?? "-", "EX", MEDIA_CACHE_TTL);
  }
  await pipe.exec();
  for (const id of mediaIds) {
    const hit = media.find((m) => m.id === id);
    if (hit) return shortcodeOf(hit.permalink);
  }
  // Unknown (older than the last 50 posts): remember briefly to avoid refetching.
  for (const id of mediaIds) await redis.set(`ai:media-code:${id}`, "-", "EX", 600);
  return null;
}

function systemPrompt(post: PostConfig): string {
  return [
    "You answer comments under an Instagram post of a news/education account.",
    `Post topic: ${post.label ?? "news"}.`,
    "Facts of the post (the only facts you may use):",
    post.facts,
    post.source ? `Official source: ${post.source}` : "",
    "",
    "Task: read the comment.",
    "- If it asks whether the news is true, asks a question about it (dates, discount, exams, who it applies to) or doubts it, write a short reply.",
    "- If it is anything else (thanks, emoji, a joke, an unrelated topic, spam, insults), answer with exactly: SKIP",
    "Reply rules:",
    "- Same language as the comment (Uzbek Latin by default; Russian or English if the comment is in them).",
    "- 1-3 sentences, friendly, no markdown, no hashtags.",
    "- Confirm it is official and give the relevant facts only. If asked something the facts do not cover, say there is no official information about that yet.",
    post.source ? "- You may end with the source link." : "",
    "- Never claim to be a human.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

async function notifyTelegram(text: string) {
  const token = process.env.TELEGRAM_NOTIFY_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_NOTIFY_CHAT_ID?.trim();
  if (!token || !chatId) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => console.error("[AI comments] Telegram notify failed", e));
}

/** Returns true when a reply was posted. Never throws. */
export async function maybeAiCommentReply({
  context,
  ownInstagramId,
  commentId,
  commentText,
  commenterId,
  commenterName,
  mediaIds,
}: {
  context: InstagramContext;
  ownInstagramId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaIds: string[];
}): Promise<boolean> {
  if (!isAiCommentReplyEnabled()) return false;
  if (!commentText?.trim() || commenterId === ownInstagramId) return false;
  const redis = getRedisConnection();
  const claimKey = `ai:comment-replied:${commentId}`;
  try {
    const code = await shortcodeForMedia(context, mediaIds);
    const post = code ? postConfigs()[code] : undefined;
    if (!post) return false;

    const claimed = await redis.set(claimKey, "1", "EX", 30 * 24 * 3600, "NX");
    if (claimed !== "OK") return false;

    const answer = await callGemini({
      system: systemPrompt(post),
      contents: [{ role: "user", parts: [{ text: commentText.slice(0, 1000) }] }],
      maxOutputTokens: 300,
    });
    if (!answer || /^\s*SKIP\b/i.test(answer)) return false;
    const reply = answer.length > 900 ? answer.slice(0, 897) + "..." : answer;

    await sendCommentReply({ context, commentId, message: reply, postId: mediaIds[0] });
    await notifyTelegram(
      [
        "🤖 Bot Instagram izohiga javob berdi",
        `Post: https://www.instagram.com/reel/${code}/`,
        `👤 ${commenterName ? "@" + commenterName : commenterId}: ${commentText}`,
        `💬 Javob: ${reply}`,
      ].join("\n")
    );
    return true;
  } catch (error) {
    await redis.del(claimKey).catch(() => {});
    console.error("[AI comments] failed", error);
    await notifyTelegram(
      `⚠️ Bot izohga javob bera olmadi: "${commentText.slice(0, 200)}"\nXato: ${String(error).slice(0, 300)}`
    );
    return false;
  }
}
