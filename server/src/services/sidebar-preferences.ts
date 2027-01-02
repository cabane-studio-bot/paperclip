import { and, asc, eq, inArray, ne, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companyUserSidebarPreferences,
  userCompanyPreferences,
  userSidebarPreferences,
} from "@paperclipai/db";
import {
  DEFAULT_SIDEBAR_PINNED_NAVIGATION,
  capAgentChatPins,
  countAgentChatPins,
  formatAgentChatPinKey,
  parseAgentChatPinKey,
  pruneStaleAgentChatPins,
  type SidebarOrderPreference,
  type SidebarPinnedNavigationPreference,
} from "@paperclipai/shared";
import { agentVisibleToUserSql } from "./agent-privacy.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INELIGIBLE_DEFAULT_AGENT_STATUSES = ["terminated", "pending_approval"] as const;

function normalizeOrderedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  }
  return orderedIds;
}

function toPreference(orderedIds: unknown, updatedAt: Date | null): SidebarOrderPreference {
  return {
    orderedIds: normalizeOrderedIds(orderedIds),
    updatedAt,
  };
}

function toPinnedNavigation(pins: unknown, updatedAt: Date | null): SidebarPinnedNavigationPreference {
  return {
    pins: pins === null || pins === undefined ? null : capAgentChatPins(normalizeOrderedIds(pins)),
    updatedAt,
  };
}

async function pruneInactiveAgentPins(db: Db, companyId: string, pins: string[]): Promise<string[]> {
  const candidateIds: string[] = [];
  let hasAgentPins = false;
  for (const key of pins) {
    const parsed = parseAgentChatPinKey(key);
    if (!parsed) continue;
    hasAgentPins = true;
    if (parsed.companyId === companyId && UUID_PATTERN.test(parsed.agentId)) {
      candidateIds.push(parsed.agentId);
    }
  }
  if (!hasAgentPins) return pins;

  const activeRows = candidateIds.length > 0
    ? await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.companyId, companyId),
            inArray(agents.id, [...new Set(candidateIds)]),
            ne(agents.status, "terminated"),
          ),
        )
    : [];
  const activeIds = new Set(activeRows.map((row) => row.id));
  return pruneStaleAgentChatPins(pins, activeIds);
}

async function resolveDefaultPinnedAgentId(
  db: Db,
  companyId: string,
  userId: string,
  options?: { includePrivateAgents?: boolean },
): Promise<string | null> {
  const visibilityFilter = options?.includePrivateAgents ? undefined : agentVisibleToUserSql(userId);
  const [preference, firstAgentRows] = await Promise.all([
    db.query.userCompanyPreferences.findFirst({
      where: and(
        eq(userCompanyPreferences.companyId, companyId),
        eq(userCompanyPreferences.userId, userId),
      ),
    }),
    db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, companyId),
          notInArray(agents.status, [...INELIGIBLE_DEFAULT_AGENT_STATUSES]),
          visibilityFilter,
        ),
      )
      .orderBy(asc(agents.createdAt), asc(agents.id))
      .limit(1),
  ]);

  const firstAgentId = firstAgentRows[0]?.id ?? null;
  const primaryAgentId = preference?.primaryAgentId ?? null;
  if (primaryAgentId) {
    if (primaryAgentId === firstAgentId) return primaryAgentId;
    const [primaryRow] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, companyId),
          eq(agents.id, primaryAgentId),
          notInArray(agents.status, [...INELIGIBLE_DEFAULT_AGENT_STATUSES]),
          visibilityFilter,
        ),
      )
      .limit(1);
    if (primaryRow) return primaryRow.id;
  }

  return firstAgentId;
}

type EnsureDefaultAgentPinOptions = {
  persist?: boolean;
  deferWhenUnset?: boolean;
  includePrivateAgents?: boolean;
};

type PinnedNavigationReadResult = {
  preference: SidebarPinnedNavigationPreference;
  mutated: boolean;
};

async function ensureDefaultAgentPin(
  db: Db,
  companyId: string,
  userId: string,
  options?: EnsureDefaultAgentPinOptions,
): Promise<PinnedNavigationReadResult> {
  const persist = options?.persist ?? true;
  const row = await db.query.companyUserSidebarPreferences.findFirst({
    where: and(
      eq(companyUserSidebarPreferences.companyId, companyId),
      eq(companyUserSidebarPreferences.userId, userId),
    ),
  });

  const activePins =
    row?.pinnedNavigation === null || row?.pinnedNavigation === undefined
      ? null
      : await pruneInactiveAgentPins(db, companyId, normalizeOrderedIds(row.pinnedNavigation));

  if (row?.defaultAgentPinInitialized) {
    return {
      preference: toPinnedNavigation(activePins, activePins === null ? null : row.updatedAt),
      mutated: false,
    };
  }

  if (activePins !== null && countAgentChatPins(activePins) > 0) {
    let mutated = false;
    if (persist) {
      const [updated] = await db
        .update(companyUserSidebarPreferences)
        .set({ defaultAgentPinInitialized: true })
        .where(
          and(
            eq(companyUserSidebarPreferences.companyId, companyId),
            eq(companyUserSidebarPreferences.userId, userId),
            eq(companyUserSidebarPreferences.defaultAgentPinInitialized, false),
          ),
        )
        .returning({ userId: companyUserSidebarPreferences.userId });
      mutated = Boolean(updated);
    }
    return {
      preference: toPinnedNavigation(activePins, row?.updatedAt ?? null),
      mutated,
    };
  }

  if (activePins === null && options?.deferWhenUnset) {
    return {
      preference: toPinnedNavigation(null, null),
      mutated: false,
    };
  }

  const defaultAgentId = await resolveDefaultPinnedAgentId(db, companyId, userId, {
    includePrivateAgents: options?.includePrivateAgents,
  });
  if (!defaultAgentId) {
    return {
      preference: toPinnedNavigation(activePins, row?.updatedAt ?? null),
      mutated: false,
    };
  }

  const basePins = activePins ?? [...DEFAULT_SIDEBAR_PINNED_NAVIGATION];
  const nextPins = capAgentChatPins(
    normalizeOrderedIds([...basePins, formatAgentChatPinKey(companyId, defaultAgentId)]),
  );
  if (!persist) {
    return {
      preference: toPinnedNavigation(nextPins, row?.updatedAt ?? null),
      mutated: false,
    };
  }

  const now = new Date();
  const [insertedOrUpdated] = await db
    .insert(companyUserSidebarPreferences)
    .values({
      companyId,
      userId,
      pinnedNavigation: nextPins,
      defaultAgentPinInitialized: true,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
      set: {
        pinnedNavigation: nextPins,
        defaultAgentPinInitialized: true,
        updatedAt: now,
      },
      setWhere: eq(companyUserSidebarPreferences.defaultAgentPinInitialized, false),
    })
    .returning();

  if (insertedOrUpdated) {
    return {
      preference: toPinnedNavigation(insertedOrUpdated.pinnedNavigation ?? nextPins, insertedOrUpdated.updatedAt ?? now),
      mutated: true,
    };
  }

  const latest = await db.query.companyUserSidebarPreferences.findFirst({
    where: and(
      eq(companyUserSidebarPreferences.companyId, companyId),
      eq(companyUserSidebarPreferences.userId, userId),
    ),
  });
  if (latest?.pinnedNavigation === null || latest?.pinnedNavigation === undefined) {
    return { preference: toPinnedNavigation(null, null), mutated: false };
  }
  const latestActivePins = await pruneInactiveAgentPins(db, companyId, normalizeOrderedIds(latest.pinnedNavigation));
  return { preference: toPinnedNavigation(latestActivePins, latest.updatedAt), mutated: false };
}

/**
 * Call inside the transaction that creates or approves a user's agent.
 * Atomically pins the user's primary (or earliest visible active) agent if
 * default agent pinning has not yet been initialized (and the user has no
 * active agent pins). Explicit user saves/unpins win.
 */
export async function initializeDefaultAgentPin(
  db: Db,
  companyId: string,
  userId: string,
): Promise<void> {
  await ensureDefaultAgentPin(db, companyId, userId, { persist: true });
}

export function sidebarPreferenceService(db: Db) {
  return {
    async getCompanyOrder(userId: string): Promise<SidebarOrderPreference> {
      const row = await db.query.userSidebarPreferences.findFirst({
        where: eq(userSidebarPreferences.userId, userId),
      });
      return toPreference(row?.companyOrder ?? [], row?.updatedAt ?? null);
    },

    async upsertCompanyOrder(userId: string, orderedIds: string[]): Promise<SidebarOrderPreference> {
      const now = new Date();
      const normalized = normalizeOrderedIds(orderedIds);
      const [row] = await db
        .insert(userSidebarPreferences)
        .values({
          userId,
          companyOrder: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [userSidebarPreferences.userId],
          set: {
            companyOrder: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPreference(row?.companyOrder ?? normalized, row?.updatedAt ?? now);
    },

    async getProjectOrder(companyId: string, userId: string): Promise<SidebarOrderPreference> {
      const row = await db.query.companyUserSidebarPreferences.findFirst({
        where: and(
          eq(companyUserSidebarPreferences.companyId, companyId),
          eq(companyUserSidebarPreferences.userId, userId),
        ),
      });
      return toPreference(row?.projectOrder ?? [], row?.updatedAt ?? null);
    },

    async upsertProjectOrder(
      companyId: string,
      userId: string,
      orderedIds: string[],
    ): Promise<SidebarOrderPreference> {
      const now = new Date();
      const normalized = normalizeOrderedIds(orderedIds);
      const [row] = await db
        .insert(companyUserSidebarPreferences)
        .values({
          companyId,
          userId,
          projectOrder: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
          set: {
            projectOrder: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPreference(row?.projectOrder ?? normalized, row?.updatedAt ?? now);
    },

    async getPinnedNavigationWithMeta(
      companyId: string,
      userId: string,
      options?: {
        persistDefaultAgentPin?: boolean;
        deferWhenUnset?: boolean;
        includePrivateAgents?: boolean;
      },
    ): Promise<PinnedNavigationReadResult> {
      return ensureDefaultAgentPin(db, companyId, userId, {
        persist: options?.persistDefaultAgentPin ?? true,
        deferWhenUnset: options?.deferWhenUnset ?? false,
        includePrivateAgents: options?.includePrivateAgents ?? false,
      });
    },

    async getPinnedNavigation(
      companyId: string,
      userId: string,
      options?: {
        persistDefaultAgentPin?: boolean;
        deferWhenUnset?: boolean;
        includePrivateAgents?: boolean;
      },
    ): Promise<SidebarPinnedNavigationPreference> {
      const { preference } = await ensureDefaultAgentPin(db, companyId, userId, {
        persist: options?.persistDefaultAgentPin ?? true,
        deferWhenUnset: options?.deferWhenUnset ?? false,
        includePrivateAgents: options?.includePrivateAgents ?? false,
      });
      return preference;
    },

    async upsertPinnedNavigation(
      companyId: string,
      userId: string,
      pins: string[],
      options?: { source?: "user" | "legacy_migration"; includePrivateAgents?: boolean },
    ): Promise<SidebarPinnedNavigationPreference> {
      const now = new Date();
      const activePins = await pruneInactiveAgentPins(db, companyId, normalizeOrderedIds(pins));
      let normalized = capAgentChatPins(activePins);
      let defaultAgentPinInitialized = true;

      if (options?.source === "legacy_migration" && countAgentChatPins(normalized) === 0) {
        const defaultAgentId = await resolveDefaultPinnedAgentId(db, companyId, userId, {
          includePrivateAgents: options.includePrivateAgents,
        });
        if (defaultAgentId) {
          normalized = capAgentChatPins(
            normalizeOrderedIds([...normalized, formatAgentChatPinKey(companyId, defaultAgentId)]),
          );
        } else {
          defaultAgentPinInitialized = false;
        }
      }

      const [row] = await db
        .insert(companyUserSidebarPreferences)
        .values({
          companyId,
          userId,
          pinnedNavigation: normalized,
          defaultAgentPinInitialized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
          set: {
            pinnedNavigation: normalized,
            defaultAgentPinInitialized,
            updatedAt: now,
          },
        })
        .returning();
      return toPinnedNavigation(row?.pinnedNavigation ?? normalized, row?.updatedAt ?? now);
    },
  };
}
