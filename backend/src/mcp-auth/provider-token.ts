import { Sealer } from '../auth/seal.js';

/**
 * The sign-in provider's refresh token of an AI agent's connection, encrypted (AES-256-GCM, with a
 * key from SESSION_SECRET for this purpose only) before it is stored. Each sealed value is bound
 * to its code or connection: one copied onto another row can't be opened there. Never stored,
 * logged or sent anywhere in plain text.
 */
export class ProviderTokenSealer {
  readonly #sealer: Sealer;

  constructor(sessionSecret: string) {
    this.#sealer = new Sealer(sessionSecret, 'mcp-idp');
  }

  /** Sealed for a connection: opened only with the same connection id. */
  sealForConnection(token: string, connectionId: string): string {
    return this.#sealer.seal(token, `connection:${connectionId}`);
  }

  /** The token, or undefined when it was sealed for another connection or changed. */
  openForConnection(sealed: string, connectionId: string): string | undefined {
    return textOrUndefined(this.#sealer.unseal(sealed, `connection:${connectionId}`));
  }

  /** Sealed for an authorization code (by its hash), between the consent and the exchange. */
  sealForCode(token: string, codeHash: string): string {
    return this.#sealer.seal(token, `code:${codeHash}`);
  }

  openForCode(sealed: string, codeHash: string): string | undefined {
    return textOrUndefined(this.#sealer.unseal(sealed, `code:${codeHash}`));
  }
}

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
