/**
 * Strip the browser `Origin` header from every request this extension makes.
 *
 * Chrome attaches `Origin: chrome-extension://<id>` to fetch calls from extension
 * contexts. It is a forbidden header, so fetch cannot remove it, and remote MCP
 * endpoints that reject browser origins answer `403`. A declarativeNetRequest
 * rule removes it at the network layer instead. `initiatorDomains` scopes the
 * rule to this extension, so web pages and content scripts keep their own
 * `Origin`.
 *
 * The extension id is only known at runtime, which is why the rule is dynamic
 * rather than declared in the manifest.
 */
const ORIGIN_RULE_ID = 1_000_000; // network-monitor's dynamic ids stay below 1_000_000

let installation: Promise<void> | undefined;

/** Install the rule once per worker lifetime; repeat calls share the install. */
export function ensureOriginHeaderRule(): Promise<void> {
  installation ??= installOriginHeaderRule().catch((error) => {
    // A failed install must stay retryable on the next start.
    installation = undefined;
    throw error;
  });
  return installation;
}

async function installOriginHeaderRule(): Promise<void> {
  const api = typeof chrome === 'undefined' ? undefined : chrome;
  const dnr = api?.declarativeNetRequest;
  const extensionId = api?.runtime?.id;
  if (!dnr?.updateDynamicRules || !extensionId) return;

  await dnr.updateDynamicRules({
    removeRuleIds: [ORIGIN_RULE_ID],
    addRules: [
      {
        id: ORIGIN_RULE_ID,
        priority: 1,
        action: {
          type: dnr.RuleActionType.MODIFY_HEADERS,
          requestHeaders: [{ header: 'origin', operation: dnr.HeaderOperation.REMOVE }],
        },
        condition: {
          initiatorDomains: [extensionId],
          resourceTypes: [dnr.ResourceType.XMLHTTPREQUEST, dnr.ResourceType.OTHER],
        },
      },
    ],
  });
}
