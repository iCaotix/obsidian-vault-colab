// @ts-check

// What the page shows besides the service's answers, shared by its pages:
// which panels are open, a message for the next refresh, and who is logged in.

export const view = {
  /** A message for the next refresh to show. */
  afterRefresh: '',
  /** The account, vault and repo whose panels are open, by id. */
  /** @type {number | null} */
  openUser: null,
  /** @type {number | null} */
  openVault: null,
  /** @type {number | null} */
  openRepo: null,
  /** A repo whose verify found a history without the head the service last saw. */
  /** @type {number | null} */
  historyMismatch: null,
  /** The admin's own username. */
  /** @type {string | null} */
  me: null,
};
