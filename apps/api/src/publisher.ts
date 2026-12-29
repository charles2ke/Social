import { ConfigurationError, adapters, type PlatformId, type PostDraft, type PublishResult, type TokenSet } from "@social/core";
import { authorizedToken, type AccountRepository, type ConnectedAccount } from "./accounts.js";

export type Publisher = {
  /** The connected account a platform publishes as, if any. */
  accountFor(platform: PlatformId): Promise<ConnectedAccount | undefined>;
  tokenFor(platform: PlatformId, accountId?: string | null): Promise<TokenSet>;
  publish(platform: PlatformId, draft: PostDraft, accountId?: string | null): Promise<PublishResult>;
};

/**
 * Resolves credentials and publishes through the platform adapters. Shared by
 * the HTTP API (immediate publishing) and the scheduler worker, so both apply
 * the same token refresh and mock-mode behaviour.
 */
export function createPublisher(repository: AccountRepository, options: { mockMode: boolean }): Publisher {
  const accountFor = (platform: PlatformId) => repository.findByPlatform(platform);

  const resolveAccount = async (platform: PlatformId, accountId?: string | null) => {
    const account = accountId === undefined ? await accountFor(platform) : accountId === null ? undefined : await repository.get(accountId);
    if (accountId && (!account || account.platform !== platform)) throw new ConfigurationError(platform, "the connected account that owns this publish attempt");
    return account;
  };

  const tokenForAccount = async (platform: PlatformId, account: ConnectedAccount | undefined): Promise<TokenSet> => {
    if (account) return authorizedToken(repository, account, (token) => adapters[platform].refreshToken(token));
    if (options.mockMode) return { accessToken: "mock", externalId: `mock-${platform}` };
    throw new ConfigurationError(platform, `a connected account — visit /api/oauth/${platform}/start`);
  };

  const tokenFor = async (platform: PlatformId, accountId?: string | null): Promise<TokenSet> =>
    tokenForAccount(platform, await resolveAccount(platform, accountId));

  return {
    accountFor,
    tokenFor,
    publish: async (platform, draft, accountId) => {
      const account = await resolveAccount(platform, accountId);
      if (platform === "facebook" && account?.requiresReconnect) {
        throw new ConfigurationError(
          platform,
          "reconnect this Facebook Page in Setup to upgrade its stored credentials before publishing",
        );
      }
      return adapters[platform].publish(await tokenForAccount(platform, account), draft);
    },
  };
}
