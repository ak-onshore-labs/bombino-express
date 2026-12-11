/**
 * Whether this page load has moved between screens of ours.
 *
 * `history.length` cannot tell: a shared link opened in a tab that already
 * visited other sites has history, none of it ours.
 */
let navigated = false;

export function markInAppNavigation(): void {
  navigated = true;
}

export function hasInAppHistory(): boolean {
  return navigated;
}
