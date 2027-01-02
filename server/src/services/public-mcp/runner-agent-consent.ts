import { agents, companies, dotAgentBindings, mcpOauthClients, mcpOauthGrants, mcpOauthRequests, type Db } from "@paperclipai/db";
import type { InstanceExperimentalSettings, McpAgentConnectionTarget } from "@paperclipai/shared";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { Request } from "express";
import { canConfigureAgentConnection } from "../../modules/agent-lifecycle/index.js";
import { agentVisibleToUserSql } from "../agent-privacy.js";
import { authorizationService, type AuthorizationActor } from "../authorization.js";
import { boardAuthService } from "../board-auth.js";
import { isCloudSupportSession, SUPPORT_SESSION_CREDENTIALS_MESSAGE } from "../cloud-support-session.js";
import { authorizeExternalBotOperator, externalBotEnabledIn } from "../external-bot-authority.js";
import { instanceSettingsService } from "../instance-settings.js";
import { mcpRedirectMatches } from "./client-metadata.js";
import { McpOAuthError } from "./oauth-error.js";

export type RunnerAgentApproval = NonNullable<typeof mcpOauthRequests.$inferSelect.agentBindingApproval>;
type RunnerOperator = Pick<RunnerAgentApproval, "operatorId" | "source">;
type RunnerBinding = typeof dotAgentBindings.$inferSelect;
type OAuthRequest = typeof mcpOauthRequests.$inferSelect;
type SavedGrant = Pick<typeof mcpOauthGrants.$inferSelect, "id" | "companyId" | "agentId" | "userId" | "purpose" | "resource" | "clientId" | "revokedAt">;
type ConnectionAgent = Pick<typeof agents.$inferSelect, "id" | "name" | "status" | "lifecycleState" | "adapterType" | "adapterConfig">;

export const duetCallback = "https://claude.ai/api/mcp/auth_callback";
export const duetOrigin = new URL(duetCallback).origin;

export function supportsDuetResource(resource: string) {
  const url = new URL(resource);
  return url.protocol === "https:" && !url.port;
}

const providerPermissions = {
  claude_duet: "This Claude connector can act as the named agent across conversations that have access to it. It can look up permitted tasks, documents, people and projects, create or assign tasks, add comments and edit tasks. Managed work requires a current assignment. It has no board account or other-company access. Connecting does not verify background delivery. Claude controls its own tools and does not report spending.",
  grok_bot: "Work as this agent. While idle, it can look up permitted tasks, documents, agents and projects, create and assign tasks, comment and edit tasks directly. Managed work, progress, deliverables and completion require a current task-bound session. No board account or other-company access. Grok plugins are account-wide; linking this Bot does not isolate credentials from other Bots on your Grok account. Grok retains its own connected apps. Usage and spending are not reported.",
  openai_dot: "Start and accept work as this agent, coordinate permitted tasks and people, read assigned skills, and use assigned app tools. Reading assigned task attachment contents sends those contents to OpenAI and requires the agent’s separate attachment setting. Workspace files and sandboxed commands require the agent’s separate workspace setting. No board account or other-company access.",
};

export function describeRunnerAccess(provider: RunnerBinding["providerKind"], scopes: string[], accessMinutes: number) {
  const permissions = providerPermissions[provider];
  if (scopes.includes("offline_access")) return { permissions, accessDuration: "Ongoing until revoked. This connection does not expire from inactivity." };
  if (provider === "claude_duet") return { permissions, accessDuration: "This connection cannot renew access. Reconnect Claude with the offline_access scope." };
  if (provider === "grok_bot") return { permissions, accessDuration: `${accessMinutes} minutes. This connection cannot renew access. Reconnect the Grok Bot plugin with ongoing access.` };
  return { permissions, accessDuration: `${accessMinutes} minutes. This client did not ask for ongoing access, so Paperclip cannot renew it. Reconnect it from the Dot setup prompt.` };
}

export function runnerPairingRedirectMatches(provider: RunnerBinding["providerKind"], request: OAuthRequest) {
  if (provider !== "claude_duet") return new URL(request.redirectUri).origin !== duetOrigin;
  return supportsDuetResource(request.resource) && request.redirectUri === duetCallback
    && (!request.clientId.startsWith("https://") || new URL(request.clientId).origin === duetOrigin);
}

export async function readPendingRunnerRequest(db: Db, id: string, resource: string, lock = false) {
  const query = db.select().from(mcpOauthRequests).where(and(eq(mcpOauthRequests.id, id),
    eq(mcpOauthRequests.resource, resource), isNull(mcpOauthRequests.decidedAt), gt(mcpOauthRequests.expiresAt, new Date())));
  const [request] = await (lock ? query.for("update") : query);
  if (!request || request.expiresAt <= new Date()) throw new McpOAuthError("invalid_request", "Connection request is expired or already decided.", 404);
  return request;
}

export function runnerConsentRedirect(request: OAuthRequest, issuer: string) {
  const redirect = new URL(request.redirectUri);
  redirect.searchParams.set("iss", issuer);
  if (request.state !== null) redirect.searchParams.set("state", request.state);
  return redirect;
}

export function requireRunnerOperator(actor: Request["actor"]): RunnerOperator {
  if (isCloudSupportSession(actor)) throw new McpOAuthError("access_denied", SUPPORT_SESSION_CREDENTIALS_MESSAGE, 403);
  if (actor.type !== "board" || !actor.userId || (actor.source !== "session" && actor.source !== "cloud_tenant")) {
    throw new McpOAuthError("access_denied", "Sign in to manage this agent connection.", 401);
  }
  return { operatorId: actor.userId, source: actor.source };
}

async function operatorForCompany(db: Db, operator: RunnerOperator, companyId: string): Promise<AuthorizationActor> {
  const { operatorId, source } = operator;
  const [access, [company]] = await Promise.all([
    boardAuthService(db).resolveBoardAccess(operatorId),
    db.select({ status: companies.status }).from(companies).where(eq(companies.id, companyId)),
  ]);
  const membership = access.memberships.find((entry) => entry.companyId === companyId && entry.status === "active");
  if (!access.user || !membership || membership.membershipRole === "viewer" || !company || company.status === "archived") {
    throw new McpOAuthError("access_denied", "Choose a company where you can manage this agent.", 403);
  }
  return { type: "board", source, userId: operatorId, companyIds: [companyId], memberships: [membership], isInstanceAdmin: false };
}

function isAvailableTarget(
  request: OAuthRequest, settings: InstanceExperimentalSettings,
  binding: RunnerBinding, agent: ConnectionAgent, oldGrant: SavedGrant | null, registeredRedirects: string[] | null,
) {
  if (!externalBotEnabledIn(settings, binding.providerKind) || agent.adapterType !== "paperclip_runner"
    || agent.adapterConfig.provider !== binding.providerKind || !canConfigureAgentConnection(agent)
    || !runnerPairingRedirectMatches(binding.providerKind, request)) return false;
  if (binding.status === "pairing") return !binding.grantId && binding.pairingExpiresAt !== null && binding.pairingExpiresAt > new Date();
  const bindingKey = binding.providerKind === "openai_dot" ? "dotBindingId" : "externalBindingId";
  if ((binding.status !== "ready" && binding.status !== "connected") || agent.adapterConfig[bindingKey] !== binding.id
    || !oldGrant || oldGrant.revokedAt || oldGrant.purpose !== "agent" || oldGrant.companyId !== binding.companyId
    || oldGrant.agentId !== binding.agentId || oldGrant.userId !== binding.operatorId || oldGrant.resource !== request.resource) return false;
  return mcpRedirectMatches(registeredRedirects ?? [], request.redirectUri,
    oldGrant.clientId === request.clientId && request.clientId.startsWith("https://"));
}

const agentProjection = {
  id: agents.id, name: agents.name, status: agents.status, lifecycleState: agents.lifecycleState,
  adapterType: agents.adapterType, adapterConfig: agents.adapterConfig,
};

function bindingScope(companyId: string, operatorId: string, bindingId?: string, generation?: number) {
  return and(eq(dotAgentBindings.companyId, companyId), eq(dotAgentBindings.operatorId, operatorId),
    isNull(dotAgentBindings.revokedAt), bindingId ? eq(dotAgentBindings.id, bindingId) : undefined,
    generation !== undefined ? eq(dotAgentBindings.generation, generation) : undefined);
}

function visibleAgentForBinding(operatorId: string) {
  return and(eq(agents.id, dotAgentBindings.agentId), eq(agents.companyId, dotAgentBindings.companyId), agentVisibleToUserSql(operatorId));
}

async function queryCandidates(db: Db, companyId: string, operatorId: string, bindingId?: string, generation?: number) {
  return db.select({ binding: dotAgentBindings, agent: agentProjection, oldGrant: {
    id: mcpOauthGrants.id, companyId: mcpOauthGrants.companyId, agentId: mcpOauthGrants.agentId,
    userId: mcpOauthGrants.userId, purpose: mcpOauthGrants.purpose, resource: mcpOauthGrants.resource,
    clientId: mcpOauthGrants.clientId, revokedAt: mcpOauthGrants.revokedAt,
  }, registeredRedirects: mcpOauthClients.redirectUris })
    .from(dotAgentBindings).innerJoin(agents, visibleAgentForBinding(operatorId))
    .leftJoin(mcpOauthGrants, eq(mcpOauthGrants.id, dotAgentBindings.grantId))
    .leftJoin(mcpOauthClients, eq(mcpOauthClients.id, mcpOauthGrants.clientId))
    .where(bindingScope(companyId, operatorId, bindingId, generation)).orderBy(asc(agents.name), asc(agents.id));
}

async function canConfigureRunnerBinding(db: Db, actor: AuthorizationActor, companyId: string, agentId?: string) {
  return (await authorizationService(db).decide({ actor, action: "agent_config:update",
    resource: agentId ? { type: "agent", companyId, agentId } : { type: "company", companyId } })).allowed;
}

async function canCreateExternalBindings(db: Db, companyId: string, operatorId: string) {
  try {
    await authorizeExternalBotOperator(db, companyId, operatorId);
    return true;
  } catch (error) {
    if (error instanceof McpOAuthError && error.code === "access_denied") return false;
    throw error;
  }
}

export async function runnerConnectionTargets(db: Db, request: OAuthRequest, operator: RunnerOperator, companyId: string, accessMinutes: number): Promise<McpAgentConnectionTarget[]> {
  if (request.requestedCompanyId && request.requestedCompanyId !== companyId) return [];
  const actor = await operatorForCompany(db, operator, companyId);
  const [settings, candidates] = await Promise.all([
    instanceSettingsService(db).getExperimentalReadOnly(),
    queryCandidates(db, companyId, operator.operatorId),
  ]);
  const available = candidates.filter(({ binding, agent, oldGrant, registeredRedirects }) =>
    isAvailableTarget(request, settings, binding, agent, oldGrant, registeredRedirects));
  const [externalAllowed, duetAllowed] = await Promise.all([
    available.some(({ binding }) => binding.providerKind !== "openai_dot")
      && canCreateExternalBindings(db, companyId, operator.operatorId),
    available.some(({ binding }) => binding.providerKind === "claude_duet") && canConfigureRunnerBinding(db, actor, companyId),
  ]);
  const allowed = { openai_dot: true, grok_bot: externalAllowed, claude_duet: externalAllowed && duetAllowed };
  return available.flatMap(({ binding, agent }) => allowed[binding.providerKind] ? [{
    bindingId: binding.id, generation: binding.generation, agentId: agent.id, agentName: agent.name,
    providerKind: binding.providerKind, intent: binding.grantId ? "reconnect" : "connect",
    ...describeRunnerAccess(binding.providerKind, request.scopes, accessMinutes),
  }] : []);
}

export async function readRunnerApprovalTarget(db: Db, request: OAuthRequest, operator: RunnerOperator,
  selection: { companyId: string; bindingId: string; generation: number }) {
  const { companyId, bindingId, generation } = selection;
  if (request.requestedCompanyId && request.requestedCompanyId !== companyId) return null;
  const actor = await operatorForCompany(db, operator, companyId);
  const [candidates, settings] = await Promise.all([
    queryCandidates(db, companyId, operator.operatorId, bindingId, generation),
    instanceSettingsService(db).getExperimentalReadOnly(),
  ]);
  const candidate = candidates[0];
  if (!candidate || !isAvailableTarget(request, settings, candidate.binding, candidate.agent, candidate.oldGrant, candidate.registeredRedirects)
    || (candidate.binding.providerKind === "claude_duet" && !await canConfigureRunnerBinding(db, actor, companyId, candidate.agent.id))
    || (candidate.binding.providerKind !== "openai_dot" && !await canCreateExternalBindings(db, companyId, operator.operatorId))) return null;
  return candidate;
}
