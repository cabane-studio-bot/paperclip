import { describe, expect, it } from "vitest";
import { readOfferedChatMessage } from "./offered-chat-message.js";

const id = "message-1";
const text = "What is 58 minus 16?";
const comment = { id, authorType: "user", body: text, bodyTruncated: false, deletedAt: null };
const wake = { fallbackFetchNeeded: false, truncated: false, commentIds: [id], latestCommentId: id, comments: [comment] };
const admitted = (prompt: string, requirement = "") =>
  JSON.stringify({ task: { prompt }, completionContract: { criteria: [{ requirement }] } });

describe("readOfferedChatMessage", () => {
  it("returns the message the admitted prompt carries, without outer whitespace", () => {
    const padded = { ...wake, comments: [{ ...comment, body: `  ${text}\n` }] };
    expect(readOfferedChatMessage(wake, id, admitted(`Chat: ${text}`))).toEqual({ id, text });
    expect(readOfferedChatMessage(padded, id, admitted(text))).toEqual({ id, text });
    expect(readOfferedChatMessage(padded, id, admitted("", text), { inContract: true })).toEqual({ id, text });
  });

  it("uses the contract copy only when asked", () => {
    expect(readOfferedChatMessage(wake, id, admitted("", text))).toBeUndefined();
    expect(readOfferedChatMessage(wake, id, admitted("", text), { inContract: true })).toEqual({ id, text });
  });

  it.each([
    ["masked", admitted("What is [REDACTED]?", "What is [REDACTED]?")],
    ["missing", admitted("")],
    ["unreadable", "{"],
  ])("omits a %s message", (_case, projected) => {
    expect(readOfferedChatMessage(wake, id, projected, { inContract: true })).toBeUndefined();
  });

  it.each([
    ["truncated", { truncated: true }],
    ["incomplete", { fallbackFetchNeeded: true }],
    ["recovery", { recovery: { attempt: 1 } }],
    ["interaction", { interactionId: "interaction-1" }],
    ["repair", { dispositionRepair: { attempt: 1 } }],
    ["continuation", { livenessContinuation: { attempt: 1 } }],
    ["external chat", { externalChatProvider: "slack" }],
    ["batched", { commentIds: ["message-0", id] }],
    ["superseded", { latestCommentId: "message-2" }],
    ["cut", { comments: [{ ...comment, bodyTruncated: true }] }],
    ["deleted", { comments: [{ ...comment, deletedAt: "2026-01-01T00:00:00.000Z" }] }],
    ["agent", { comments: [{ ...comment, authorType: "agent" }] }],
  ])("omits the message of a %s wake", (_case, change) => {
    expect(readOfferedChatMessage({ ...wake, ...change }, id, admitted(text, text), { inContract: true })).toBeUndefined();
  });
});
