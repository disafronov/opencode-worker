# Validate declared deployment boundaries, not runtime reachability.
def networks($service): .services[$service].networks | keys;
def secrets($service): [.services[$service].secrets[]? | .source] | sort;
def ports($service): [.services[$service].ports[]? | .target] | sort;
def check($ok; $message): if $ok then . else error($message) end;
($ARGS.named.invitations // false) as $enabled
| check((.services | keys) == (["code-server", "kleidophoros", "opencode", "reconciler"] + (if $enabled then ["github-invitations-reconciler"] else [] end) | sort); "Unexpected service inventory")
| check(networks("opencode") == ["kleidophoros", "reconciliation"]; "OpenCode networks")
| check(networks("reconciler") == ["reconciliation"]; "Reconciler networks")
| check(networks("code-server") == ["kleidophoros"]; "Code-server networks")
| check(networks("kleidophoros") == ["kleidophoros"]; "Kleidophoros networks")
| check(.networks.reconciliation.internal == true; "Reconciliation must be internal")
| check(.networks.kleidophoros.internal != true; "Client network must permit egress")
| check(ports("opencode") == [4096] and ports("code-server") == [8080]; "Client ports")
| check(ports("reconciler") == [] and ports("kleidophoros") == []; "Unexpected published ports")
| check(secrets("kleidophoros") == ["git-auth", "mcp-auth"]; "Proxy secrets")
| check(all(.services[]; (.network_mode // "") == ""); "Unexpected network mode")
| check(all(.services | to_entries[] | select(.key != "github-invitations-reconciler"); ([.value.secrets[]? | .source] | index("github-invitations-token")) == null and ((.value.environment // {}) | has("GITHUB_INVITE_TOKEN") | not)); "Invitation credential leaked")
| if $enabled then
    check(networks("github-invitations-reconciler") == ["github-invitations"]; "Invitation network")
    | check(.networks["github-invitations"].internal != true; "Invitation network must permit egress")
    | check(ports("github-invitations-reconciler") == []; "Invitation ports")
    | check(secrets("github-invitations-reconciler") == ["github-invitations-token"]; "Invitation secret")
    | check((.services["github-invitations-reconciler"].volumes // []) == []; "Invitation volumes")
  else . end
| true
