/** The one current message of an ordinary chat wake, only when the admitted text carries it whole and unmasked.
 * `inContract` also accepts a copy in the completion contract, for offers that leave it out of the prompt. */
export function readOfferedChatMessage(wake: Record<string, unknown> | undefined, messageId: unknown, projectedText: unknown,
  options?: { inContract?: boolean }) {
  if (typeof messageId !== "string" || typeof projectedText !== "string" ||
    wake?.fallbackFetchNeeded !== false || wake.truncated !== false || wake.externalChatProvider || wake.recovery ||
    wake.interactionId || wake.dispositionRepair || wake.livenessContinuation ||
    !Array.isArray(wake.commentIds) || wake.commentIds.length !== 1 ||
    wake.commentIds[0] !== messageId || wake.latestCommentId !== messageId) return;
  const [comment] = Array.isArray(wake.comments) ? wake.comments : [];
  if (comment?.id !== messageId || comment.authorType !== "user" || comment.bodyTruncated !== false
      || comment.deletedAt !== null || typeof comment.body !== "string") return;
  // Paperclip trims the copies it puts in the contract.
  const text = comment.body.trim();
  if (!text) return;
  try {
    const admitted = JSON.parse(projectedText);
    const criteria = options?.inContract ? admitted?.completionContract?.criteria : undefined;
    const copies: unknown[] = [admitted?.task?.prompt,
      ...(Array.isArray(criteria) ? criteria.map(criterion => criterion?.requirement) : [])];
    if (copies.some(copy => typeof copy === "string" && copy.includes(text))) return { id: messageId, text };
  } catch {}
}
