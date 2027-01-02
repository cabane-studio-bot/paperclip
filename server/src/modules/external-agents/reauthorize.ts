import { dotAgentBindings, mcpEventSubscriptions, mcpOauthGrants, type Db } from "@paperclipai/db";
import { and, eq, isNull } from "drizzle-orm";
import { conflict } from "../../errors.js";
import { logActivity } from "../../services/activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import { renewGrokRoutineAuthorization } from "../../services/grok-bot/routine.js";
import { assertNoExternalOverlap, type ExternalAdmissionTransaction } from "./admission.js";

type Binding = typeof dotAgentBindings.$inferSelect;
type Grant = typeof mcpOauthGrants.$inferSelect;

export async function replaceExternalAgentAuthorization(tx: ExternalAdmissionTransaction, binding: Binding, grant: Grant) {
  const previousGrantId = binding.grantId;
  if (!previousGrantId) throw conflict("This agent connection changed. Start a new connection request.");
  const { companyId, agentId } = binding;
  const database = tx as unknown as Db;
  await assertNoExternalOverlap(tx, companyId, agentId);

  const now = new Date();
  const generation = binding.generation + 1;
  const [previous] = await tx.update(mcpOauthGrants).set({ revokedAt: now }).where(and(
    eq(mcpOauthGrants.id, previousGrantId), eq(mcpOauthGrants.companyId, companyId),
    eq(mcpOauthGrants.agentId, agentId), eq(mcpOauthGrants.userId, binding.operatorId), isNull(mcpOauthGrants.revokedAt),
  )).returning({ clientId: mcpOauthGrants.clientId });
  if (!previous) throw conflict("This agent connection changed. Start a new connection request.");
  await logActivity(database, { companyId, actorType: "user", actorId: binding.operatorId, action: "mcp.connection_revoked",
    entityType: "mcp_connection", entityId: previousGrantId, details: { clientId: previous.clientId, reason: "reconnected" } });
  await tx.update(dotAgentBindings).set({ grantId: grant.id, generation, status: "connected", readyAt: null,
    challengeHash: null, challengeExpiresAt: null, updatedAt: now }).where(eq(dotAgentBindings.id, binding.id));
  if (binding.providerKind === "openai_dot") {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${binding.id}`);
    await tx.delete(mcpEventSubscriptions).where(and(eq(mcpEventSubscriptions.companyId, companyId),
      eq(mcpEventSubscriptions.bindingId, binding.id), eq(mcpEventSubscriptions.grantId, previousGrantId)));
  }
  if (binding.providerKind === "grok_bot") {
    await renewGrokRoutineAuthorization(database, { companyId, agentId, bindingId: binding.id,
      generation: binding.generation, previousGrantId, now });
  }
  return generation;
}
