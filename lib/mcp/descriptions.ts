/**
 * Parameter descriptions shared by more than one tool.
 *
 * The same concept has to read the same way everywhere. Before this file the
 * tab default was spelled three different ways across servers, and the model had
 * to reconcile them on every tool call.
 */

/**
 * The default every page/browser tool applies when `tabId` is omitted.
 *
 * The default is not always "the active tab": when the side panel follows the
 * active tab, a conversation is bound to one tab, and its tools keep acting on
 * that tab even if the user switches away (`doc/panel-scope.md`). Saying only
 * "active tab" made the model reason about a page it was not going to touch.
 */
export const TAB_ID_DESCRIPTION =
  "Tab ID (default: this conversation's tab, or the active tab)";
