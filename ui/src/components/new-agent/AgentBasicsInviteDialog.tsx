import { useState, type ComponentProps } from "react";
import { AgentBasicsDialog } from "./AgentBasicsDialog";
import { ExternalAgentInviteDialog } from "./ExternalAgentInviteDialog";

export function AgentBasicsInviteDialog({
  companyId,
  ...props
}: Omit<ComponentProps<typeof AgentBasicsDialog>, "onInvite" | "open"> & {
  companyId: string | null | undefined;
}) {
  const [invite, setInvite] = useState(false);
  return (
    <>
      <AgentBasicsDialog
        {...props}
        open={!invite}
        onInvite={companyId && !props.setupAgentId ? () => setInvite(true) : undefined}
      />
      {invite && companyId && (
        <ExternalAgentInviteDialog
          companyId={companyId}
          onClose={props.onClose}
          onBack={() => setInvite(false)}
        />
      )}
    </>
  );
}
