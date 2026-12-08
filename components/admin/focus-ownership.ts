/**
 * True when focus still belongs to `root` or was lost (null or <body>). A success handler uses it
 * to decide whether it may move focus to its status: if the user tabbed elsewhere while the
 * request ran, focus stays where they put it.
 */
export function focusIsInOrLost(root: Element | null): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body) return true;
  return root !== null && root.contains(active);
}
