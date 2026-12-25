/** Leaving the app for an AI agent's address or the sign-in provider's (one object, so tests can watch it). */
export const browser = {
  leave(url: string): void {
    window.location.assign(url);
  },
};
