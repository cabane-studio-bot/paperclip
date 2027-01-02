import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { McpAgentConnectionTarget, McpConnectionRequest } from "@paperclipai/shared";
import { api } from "@/api/client";
import { classifyError, describeError } from "@/api/errors";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { useResilientFetch } from "@/hooks/useResilientFetch";

type AgentDecision = { decision: "deny" } | {
  decision: "approve";
  companyId: string;
  bindingId: string;
  generation: number;
};

function targetKey(target: McpAgentConnectionTarget) {
  return `${target.bindingId}:${target.generation}`;
}

export function McpAgentConsent({ request, requestReady, reviewPath, onUseCode }: {
  request: McpConnectionRequest;
  requestReady: boolean;
  reviewPath: string;
  onUseCode: () => void;
}) {
  const [companyId, setCompanyId] = useState(() => request.requestedCompanyId ?? request.companies.find((company) => company.canWrite)?.id ?? "");
  const [selection, setSelection] = useState("");
  const company = request.companies.find((item) => item.id === companyId);
  const requestUrl = `/dot-mcp/requests/${encodeURIComponent(request.id)}`;
  const targets = useResilientFetch({
    key: ["mcp-agent-targets", request.id, companyId],
    enabled: requestReady && !request.requiresSignIn && Boolean(company?.canWrite),
    fetcher: (signal) => api.get<McpAgentConnectionTarget[]>(`${requestUrl}/agent-targets?${new URLSearchParams({ companyId })}`, { signal, cache: "no-store" }),
    keepDataOnError: false,
  });
  const available = targets.view.kind === "ready" && company?.canWrite ? targets.data : undefined;
  const selected = available?.find((target) => targetKey(target) === selection);
  const needsOngoingAccess = selected && selected.providerKind !== "openai_dot" && !request.offlineAccess;
  const consent = useMutation({
    mutationFn: (input: AgentDecision) => api.post<{ redirectUrl: string }>(`${requestUrl}/agent-consent`, input),
    onError: (error) => {
      if (classifyError(error) === "conflict") {
        setSelection("");
        targets.refetch();
      }
    },
  });

  if (request.requiresSignIn || targets.errorKind === "auth" || classifyError(consent.error) === "auth") {
    return <div className="flex flex-wrap items-center justify-between gap-3">
      <Button variant="outline" type="button" onClick={onUseCode}>Use a pairing code</Button>
      <Button asChild><a href={`/auth?next=${encodeURIComponent(reviewPath)}`}>Sign in to Paperclip</a></Button>
    </div>;
  }

  function submit(input: AgentDecision) {
    consent.mutate(input, { onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl) });
  }

  const canApprove = Boolean(requestReady && selected && !targets.isFetching && !needsOngoingAccess && !consent.isPending);
  const chooseCompany = !request.requestedCompanyId && request.companies.some((item) => item.id !== companyId && item.canWrite);
  return <div className="space-y-4">
    {chooseCompany ? <label className="block space-y-1 text-sm">
      <span>Company</span>
      <NativeSelect aria-label="Company" value={company?.id ?? ""} disabled={consent.isPending} onChange={(event) => {
        setCompanyId(event.target.value);
        setSelection("");
        consent.reset();
      }}>
        {!company && <option value="" disabled>Choose a company</option>}
        {request.companies.map((item) => <option key={item.id} value={item.id} disabled={!item.canWrite}>{item.name}</option>)}
      </NativeSelect>
    </label> : company && <p className="text-sm">Company <strong><bdi>{company.name}</bdi></strong></p>}
    {!company?.canWrite && <p className="text-sm text-muted-foreground">Sign in with an account that can connect agents in this company, or ask an operator to finish setup.</p>}
    {company?.canWrite && requestReady && (targets.view.kind === "loading" || targets.view.kind === "reconnecting") && <p role="status" className="text-sm text-muted-foreground">Loading agents…</p>}
    {targets.view.kind === "error" && <QueryErrorState size="inline" error={targets.error} action="load agents for this connection" onRetry={targets.view.retry} retrying={targets.isFetching} />}
    {available?.length === 0 && <p className="text-sm text-muted-foreground">No agents are available to connect. Open the agent’s Harness / Runtime in Paperclip to start setup, or ask the person who paired it to reconnect.</p>}
    {Boolean(available?.length) && <label className="block space-y-1 text-sm">
      <span>Agent</span>
      <NativeSelect aria-label="Agent" value={selected ? selection : ""} disabled={consent.isPending} onChange={(event) => {
        setSelection(event.target.value);
        consent.reset();
      }}>
        <option value="" disabled>Choose an agent</option>
        {available?.map((target) => <option key={targetKey(target)} value={targetKey(target)}>{target.agentName}</option>)}
      </NativeSelect>
    </label>}
    {selected && <div className="space-y-2 text-sm">
      <p>This connection can act as <strong><bdi>{selected.agentName}</bdi></strong> in <strong><bdi>{company?.name}</bdi></strong>.</p>
      {selected.providerKind === "claude_duet" && <p>Other conversations with access to this connector in your Claude account can use this agent too.</p>}
      <dl className="space-y-2 rounded-md border border-border p-3">
        <div><dt className="text-muted-foreground">Permissions</dt><dd>{selected.permissions}</dd></div>
        <div><dt className="text-muted-foreground">Access duration</dt><dd>{selected.accessDuration}</dd></div>
      </dl>
      {needsOngoingAccess && <p role="alert" className="text-destructive">Restart the connection from your assistant and request ongoing access (offline_access).</p>}
    </div>}
    {consent.error && <p role="alert" className="text-sm text-destructive">{describeError(consent.error, { action: "approve this connection" }).body}</p>}
    <Button variant="link" type="button" className="p-0" disabled={consent.isPending} onClick={onUseCode}>Use a pairing code</Button>
    <div className="flex items-center justify-between gap-3">
      <Button variant="outline" type="button" disabled={!requestReady || consent.isPending} onClick={() => submit({ decision: "deny" })}>Cancel</Button>
      <Button type="button" className="h-auto min-h-10 min-w-0 shrink whitespace-normal" disabled={!canApprove} onClick={() => {
        if (selected && canApprove) submit({ decision: "approve", companyId, bindingId: selected.bindingId, generation: selected.generation });
      }}>
        {consent.isPending && consent.variables?.decision === "approve" ? "Connecting…" : selected ? `${selected.intent === "reconnect" ? "Reconnect" : "Connect"} ${selected.agentName}` : "Allow agent connection"}
      </Button>
    </div>
  </div>;
}
