/**
 * Parameter descriptions shared by more than one tool.
 *
 * The same concept has to read the same way everywhere. Before this file the
 * tab default was spelled three different ways across servers, and the model had
 * to reconcile them on every tool call.
 */

/** The default every page/browser tool applies when `tabId` is omitted. */
export const TAB_ID_DESCRIPTION = 'Tab ID (default: active tab)';
