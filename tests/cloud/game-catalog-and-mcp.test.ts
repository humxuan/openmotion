import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PAT_SCOPES,
  type AuthContext,
} from '../../src/contracts/auth.ts';
import {
  InMemoryAuthCache,
  InMemoryAuthStore,
  createAuthRoutes,
  createPat,
  isAllowedNativeAppScheme,
  isAllowedOAuthRedirectUri,
  renderOAuthConsentHtml,
} from '../../src/auth/index.ts';
import { createApiApp } from '../../src/entrypoints/api.ts';
import { parseConfig } from '../../src/infra/config.ts';
import {
  InMemoryMcpSessionStore,
  isAllowedMcpOrigin,
} from '../../src/mcp/http-transport.ts';
import {
  GameAssetSearchService,
  decodeAssetSearchCursor,
  encodeAssetSearchCursor,
  validateFreeAssetListingLinks,
} from '../../src/services/game-asset-search-service.ts';
import { GameCatalogService } from '../../src/services/game-catalog-service.ts';
import { gameCatalogGenre, WITHDRAWN_GAME_TEMPLATES, type GameCard } from '../../shared/game-contract.ts';
import {
  FREE_GAME_ASSET_ALL_PROVIDERS,
  GAME_ASSET_SEARCH_CURSOR_MAX_LENGTH,
  GAME_ASSET_SEARCH_MAX_QUERY_LENGTH,
} from '../../shared/model-catalog.ts';
import { legacyGameCatalogTools, phase1Tools } from '../../shared/phase1-tools.ts';
import { mediaOrigin } from '../../shared/repository-media.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

async function createMockApiFixture(options: {
  authMode?: 'oidc' | 'dev';
  appPublicOrigin?: string;
  gamePlayPublicOrigin?: string;
  redirectFromHosts?: string;
  gameAssetSearchFetcher?: typeof fetch;
} = {}) {
  const authMode = options.authMode ?? 'oidc';
  const config = parseConfig({
    NODE_ENV: 'test',
    APP_PUBLIC_ORIGIN: options.appPublicOrigin ?? 'https://apps.open-design.ai',
    ...(options.gamePlayPublicOrigin ? { GAME_PLAY_PUBLIC_ORIGIN: options.gamePlayPublicOrigin } : {}),
    ...(options.redirectFromHosts ? { APP_REDIRECT_FROM_HOSTS: options.redirectFromHosts } : {}),
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    AUTH_MODE: authMode,
    MODEL_GATEWAY_MODE: 'mock',
    ...(authMode === 'oidc'
      ? {
          OIDC_ISSUER: 'https://auth.example.test',
          OIDC_CLIENT_ID: 'openmotion-test',
          SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789abcdef',
        }
      : {}),
  });

  const authStore = new InMemoryAuthStore();
  await authStore.ensureDevTenant({ workspaceId: config.DEV_WORKSPACE_ID, userId: config.DEV_USER_ID });
  const authCache = new InMemoryAuthCache();

  const noopDb = {} as any;
  const noopStorage = {
    headObject: async () => null,
    getObject: async () => null,
    putObject: async () => ({ sha256: '0'.repeat(64), sizeBytes: 0, etag: 'e' }),
    presignGet: async () => 'https://storage.example.test/obj',
    presignPut: async () => 'https://storage.example.test/put',
    deleteObject: async () => {},
  } as any;
  const noopQueues = {
    enqueueMediaIngest: async () => 'job-1',
    enqueueMediaGenerate: async () => 'job-2',
    enqueueRenderExport: async () => 'job-3',
    renderExport: {},
  } as any;
  const noopEventBus = {
    publish: async () => 0,
    subscribe: async () => async () => {},
    getRenderWorkersHealth: async () => [],
  };

  const { app, services } = createApiApp({
    config,
    db: noopDb,
    storage: noopStorage,
    queues: noopQueues,
    eventBus: noopEventBus,
    authStore,
    authCache,
    mcpSessionStore: new InMemoryMcpSessionStore(),
    disableWelcomeBootstrap: true,
    runtimeRoot: REPO_ROOT,
    gameAssetSearchFetcher: options.gameAssetSearchFetcher,
  });

  return { app, services, config, authStore, authCache };
}

function createMockAssetFetcher(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const parsed = new URL(url);
    const type = parsed.searchParams.get('type') ?? 'model';
    const offset = Number(parsed.searchParams.get('offset') ?? '0');

    if (type === 'model') {
      const results =
        offset === 0
          ? [
              {
                id: 'polyhaven:wooden_crate',
                title: 'Wooden Crate',
                provider: 'polyhaven',
                type: 'model',
                price: { free: true },
                url: 'https://polyhaven.com/a/wooden_crate',
                thumbnailUrl: 'https://cdn.polyhaven.com/asset_img/thumbs/wooden_crate.png',
                downloadUrl: 'https://dl.polyhaven.org/file/ph-assets/Models/glb/1k/wooden_crate.glb',
                author: 'Poly Haven',
                license: { name: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
                formats: ['glb', 'gltf'],
                downloadable: true,
              },
              {
                id: 'polyfork:lowpoly-knight',
                title: 'Lowpoly Knight',
                provider: 'polyfork',
                type: 'model',
                price: { free: true },
                url: 'https://polyfork.dev/asset/lowpoly-knight',
                thumbnailUrl: 'https://polyfork.dev/thumbs/lowpoly-knight.png',
                author: 'Polyfork',
                license: { name: 'CC-BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
                formats: ['glb'],
                downloadable: true,
              },
              // Malicious / disallowed domain spoof MUST be filtered out!
              {
                id: 'polyhaven:spoofed_asset',
                title: 'Spoofed Evil Host',
                provider: 'polyhaven',
                type: 'model',
                price: { free: true },
                url: 'https://evil.example.com/a/spoofed_asset',
                thumbnailUrl: 'https://cdn.polyhaven.com/asset_img/thumbs/spoofed.png',
                formats: ['glb'],
                downloadable: true,
              },
              // Non-free item MUST be filtered out!
              {
                id: 'polyhaven:paid_asset',
                title: 'Paid Asset',
                provider: 'polyhaven',
                type: 'model',
                price: { free: false },
                url: 'https://polyhaven.com/a/paid_asset',
                thumbnailUrl: 'https://cdn.polyhaven.com/asset_img/thumbs/paid.png',
                formats: ['glb'],
                downloadable: true,
              },
            ]
          : [
              {
                id: 'threedassets:medieval-shield',
                title: 'Medieval Shield',
                provider: 'threedassets',
                type: 'model',
                price: { free: true },
                url: 'https://3dassets.dev/assets/medieval-shield',
                thumbnailUrl: 'https://cdn.3dassets.dev/thumbs/medieval-shield.webp',
                author: '3DAssets',
                license: { name: 'CC0' },
                formats: ['glb'],
                downloadable: true,
              },
            ];
      return new Response(
        JSON.stringify({
          results,
          providers: [{ provider: 'polyhaven', status: 'ok', count: results.length, total: 10 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const results = [
      {
        id: 'kenney:platformer-pack',
        title: 'Platformer Pack',
        provider: 'kenney',
        type,
        price: { free: true },
        url: 'https://kenney.nl/assets/platformer-pack',
        thumbnailUrl: 'https://kenney.nl/media/pages/assets/platformer-pack/sample.png',
        author: 'Kenney',
        license: { name: 'CC0 1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
        downloadable: false,
      },
      {
        id: 'itchio:ansimuz/gothicvania',
        title: 'Gothicvania Sprites',
        provider: 'itchio',
        type,
        price: { free: true },
        url: 'https://ansimuz.itch.io/gothicvania',
        thumbnailUrl: 'https://img.itch.zone/aW1nLzEyMzQ1LnBuZw==/315x250%23c/abc.png',
        author: 'ansimuz',
        license: { name: 'CC-BY 4.0' },
        downloadable: false,
      },
      {
        id: 'opengameart:pixel-heart',
        title: 'Pixel Heart',
        provider: 'opengameart',
        type,
        price: { free: true },
        url: 'https://opengameart.org/content/pixel-heart',
        thumbnailUrl: 'https://opengameart.org/sites/default/files/heart.png',
        author: 'PixelMaker',
        license: { name: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
        downloadable: false,
      },
      // Non-HTTPS thumbnail must be dropped
      {
        id: 'kenney:insecure-pack',
        title: 'Insecure Pack',
        provider: 'kenney',
        type,
        price: { free: true },
        url: 'https://kenney.nl/assets/insecure-pack',
        thumbnailUrl: 'http://kenney.nl/insecure.png',
        downloadable: false,
      },
    ];
    return new Response(
      JSON.stringify({
        results,
        providers: [{ provider: 'kenney', status: 'ok', count: results.length, total: 3 }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
}

describe('OpenGame Stage 1 — Official Templates, 4 Kits, Blacklist & Public Guest HTTP API', () => {
  it('exposes and filters imported genre and tag IDs while preserving the legacy genre', async () => {
    const { app } = await createMockApiFixture();

    const detail = await app.request('/motion-api/games/stickman-race');
    assert.equal(detail.status, 200);
    const { game } = await detail.json();
    assert.equal(game.genre, 'casual');
    assert.equal(game.genreId, 'arcade');
    assert.ok(game.tagIds.includes('platform-wechat'));

    const list = async (query: string) => {
      const res = await app.request(`/motion-api/games?${query}`);
      assert.equal(res.status, 200);
      return res.json();
    };
    const wechat = await list('tag=platform-wechat');
    assert.equal(wechat.total, 101);
    assert.ok(wechat.games.every((card: { tagIds?: string[] }) => card.tagIds?.includes('platform-wechat')));
    assert.equal((await list('tag=FORMAT-PORTRAIT')).total, 61);
    assert.equal((await list('q=platform-wechat')).total, 101);
    const arcade = await list('genre=arcade&tag=platform-wechat');
    assert.equal(arcade.total, 4);
    assert.ok(arcade.games.some((card: { id: string }) => card.id === 'stickman-race'));
    assert.equal((await list('genre=casual&q=stickman-race')).total, 0);
    assert.equal((await list('topEarning=true&tag=platform-wechat')).total, 0);
  });

  it('matches the published OpenGame genre taxonomy for the official catalog', async () => {
    const { app } = await createMockApiFixture();
    const response = await app.request('/motion-api/games');
    assert.equal(response.status, 200);
    const { games, total } = await response.json() as { games: GameCard[]; total: number };
    const counts: Record<string, number> = {};
    for (const game of games) {
      const genre = gameCatalogGenre(game);
      counts[genre] = (counts[genre] ?? 0) + 1;
    }
    assert.equal(games.length, total);
    assert.deepEqual(counts, {
      shooter: 38, platformer: 26, story: 10, casual: 105, racing: 17, horror: 2,
      strategy: 20, puzzle: 99, simulation: 25, arcade: 30, rpg: 1, roguelike: 2,
    });

    for (const [genre, count, exampleId] of [
      ['puzzle', 99, '3d-mahjong'],
      ['rpg', 1, 'idle-big-boss'],
      ['roguelike', 2, 'backpack-hero'],
    ] as const) {
      const filtered = await app.request(`/motion-api/games?genre=${genre}`);
      assert.equal(filtered.status, 200);
      const result = await filtered.json() as { games: GameCard[]; total: number };
      assert.equal(result.total, count);
      assert.ok(result.games.some(game => game.id === exampleId && game.genreId === genre));
    }
  });

  it('serves 375 official templates, preserves TOP赚钱, and excludes the three withdrawn templates', async () => {
    const { app } = await createMockApiFixture({
      authMode: 'oidc',
      appPublicOrigin: 'https://apps.open-design.ai',
      gamePlayPublicOrigin: 'https://play.opengame.example',
    });

    const isolatedAuth = await app.request('https://play.opengame.example/auth/me', {
      headers: { Host: 'play.opengame.example' },
    });
    assert.equal(isolatedAuth.status, 403);
    assert.equal(isolatedAuth.headers.get('cache-control'), 'no-store');

    // Unauthenticated guest GET /motion-api/games returns 200 (zero 401/500)
    const listRes = await app.request('/motion-api/games');
    assert.equal(listRes.status, 200);
    const catalog = (await listRes.json()) as {
      schemaVersion: number;
      playOrigin: string | null;
      total: number;
      topEarningCount: number;
      excludedCount: number;
      games: Array<{
        id: string;
        playUrl: string;
        cover: string | null;
        topEarning?: boolean;
        tags?: string[];
        bundleUrl?: string | null;
        bundleSha256?: string | null;
        bundleBytes?: number | null;
        i18n?: Record<string, { title?: string; controls?: string }>;
      }>;
      kits: Array<{ id: string; files: string[]; baseUrl: string }>;
    };

    assert.equal(catalog.schemaVersion, 1);
    assert.equal(catalog.playOrigin, 'https://play.opengame.example');
    assert.equal(catalog.total, 375);
    assert.equal(catalog.games.length, 375);
    assert.equal(catalog.topEarningCount, 243);
    assert.equal(catalog.excludedCount, 3);
    assert.equal(catalog.kits.length, 4);
    assert.deepEqual(catalog.kits.map((k) => k.id), ['arcade-2d', 'coop-3d', 'characters', 'vendor']);

    // Curated flagship order places catch-goose-3d first
    assert.equal(catalog.games[0].id, 'catch-goose-3d');
    assert.equal(catalog.games[0].playUrl, 'https://play.opengame.example/games/catch-goose-3d/index.html');
    assert.equal(catalog.games[0].cover, '/motion-api/games/catch-goose-3d/cover');
    assert.equal(catalog.games[0].topEarning, true);
    assert.ok(catalog.games[0].bundleUrl?.startsWith(`${mediaOrigin}/open-game/games/objects/`));
    assert.match(catalog.games[0].bundleSha256 ?? '', /^[a-f0-9]{64}$/);
    assert.ok((catalog.games[0].bundleBytes ?? 0) > 0);

    // 3 withdrawn templates MUST NOT appear anywhere
    const returnedIds = new Set(catalog.games.map((g) => g.id));
    for (const withdrawnId of WITHDRAWN_GAME_TEMPLATES) {
      assert.ok(!returnedIds.has(withdrawnId), `Withdrawn template leaked: ${withdrawnId}`);
      const detail404 = await app.request(`/motion-api/games/${withdrawnId}`);
      assert.equal(detail404.status, 404);
      const cover404 = await app.request(`/motion-api/games/${withdrawnId}/cover`);
      assert.equal(cover404.status, 404);
    }
    // Obsolete hollow-signal must be removed
    assert.ok(!returnedIds.has('hollow-signal'));
    // New in-repo templates fruit-gym & slacking-evo must be present
    assert.ok(returnedIds.has('fruit-gym'));
    assert.ok(returnedIds.has('slacking-evo'));

    const hosted = catalog.games.find((game) => game.id === 'car-circle');
    assert.ok(hosted);
    assert.match(hosted.cover ?? '', /^https:\/\/r\.open-design\.ai\/files\/[a-f0-9]{64}$/);
    assert.equal(hosted.playUrl, 'https://play.opengame.example/games/car-circle/index.html');
    assert.match(hosted.bundleUrl ?? '', /\/open-game\/games\/objects\/[a-f0-9]{64}\.zip$/);
    assert.ok(hosted.i18n?.['pt-BR']?.title);
    assert.ok(hosted.i18n?.['pt-BR']?.controls);
    assert.equal(hosted.i18n?.['pt-br'], undefined);

    const stickman = catalog.games.find((game) => game.id === 'stickman-race');
    assert.ok(stickman);
    assert.equal(stickman.playUrl, 'https://play.opengame.example/games/stickman-race/index.html');
    assert.equal(stickman.bundleUrl, null);
    assert.equal(stickman.bundleSha256, null);
    assert.equal(stickman.bundleBytes, null);

    // Guest filter by topEarning=1 returns exact 243
    const topRes = await app.request('/api/games?topEarning=1');
    assert.equal(topRes.status, 200);
    const topBody = (await topRes.json()) as { total: number; games: Array<{ topEarning: boolean }> };
    assert.equal(topBody.total, 243);
    assert.ok(topBody.games.every((g) => g.topEarning === true));

    // Guest detail, cover + ETag 304, and kit file downloads
    const detailRes = await app.request('/api/games/catch-goose-3d');
    assert.equal(detailRes.status, 200);
    const coverRes = await app.request('/motion-api/games/catch-goose-3d/cover');
    assert.equal(coverRes.status, 200);
    assert.equal(coverRes.headers.get('content-type'), 'image/webp');
    const etag = coverRes.headers.get('etag');
    assert.ok(etag);
    const cover304 = await app.request('/motion-api/games/catch-goose-3d/cover', {
      headers: { 'If-None-Match': etag! },
    });
    assert.equal(cover304.status, 304);

    // Official kit downloads + path traversal protection
    const kitRes = await app.request('/api/games/kits/vendor/GameFeel.js');
    assert.equal(kitRes.status, 200);
    assert.match(kitRes.headers.get('content-type') ?? '', /^text\/javascript/);
    const traversalRes = await app.request('/api/games/kits/vendor/..%2F..%2Fgame-downloads.json');
    assert.equal(traversalRes.status, 400);

    // Public /connect/integration advertises dynamic gamePlayOrigin without auth
    const integrationRes = await app.request('/connect/integration');
    assert.equal(integrationRes.status, 200);
    const integration = (await integrationRes.json()) as { gamePlayOrigin?: string };
    assert.equal(integration.gamePlayOrigin, 'https://play.opengame.example');

    // Mutating /motion-api/games remains blocked (401 for unauthenticated in OIDC, 501 for authenticated)
    const unauthPost = await app.request('/motion-api/games', { method: 'POST' });
    assert.equal(unauthPost.status, 401);
  });
});

describe('OpenGame Stage 1 — Catalog without a static play origin', () => {
  it('sends no play URL instead of a main-site path that no route serves', async () => {
    const { app } = await createMockApiFixture({ authMode: 'oidc' });

    const listRes = await app.request('/motion-api/games');
    assert.equal(listRes.status, 200);
    const catalog = (await listRes.json()) as { playOrigin: string | null; games: Array<{ id: string; playUrl: string | null }> };
    assert.equal(catalog.playOrigin, null);
    assert.equal(catalog.games.length, 375);
    assert.deepEqual(catalog.games.filter((game) => game.playUrl !== null).map((game) => game.id), []);

    const detailRes = await app.request('/motion-api/games/catch-goose-3d');
    assert.equal(detailRes.status, 200);
    assert.ok(!JSON.stringify(await detailRes.json()).includes('/play/index.html'));
  });
});

describe('OpenGame Stage 1 — Cloud MCP Tools (opendesign_catalog + hidden openmotion_game_* aliases)', () => {
  it('exposes both read-only game MCP tools via PAT Bearer fallback with zero new OAuth scopes and strict allowlist/stateless pagination', async () => {
    const fetchCalls: string[] = [];
    const { app, config, authStore } = await createMockApiFixture({
      authMode: 'oidc',
      appPublicOrigin: 'https://apps.open-design.ai',
      gamePlayPublicOrigin: 'https://play.opengame.example',
      gameAssetSearchFetcher: createMockAssetFetcher(fetchCalls),
    });

    const ownerAuth: AuthContext = {
      workspaceId: config.DEV_WORKSPACE_ID,
      userId: config.DEV_USER_ID,
      role: 'owner',
      scopes: [...DEFAULT_PAT_SCOPES],
      authMode: 'oidc',
      authMethod: 'session_cookie',
    };
    const fullPat = await createPat(authStore, ownerAuth, { name: 'workbuddy-pat-fallback' });
    const restrictedPat = await createPat(authStore, ownerAuth, {
      name: 'projects-only-pat',
      scopes: ['mcp:tools', 'projects:read'],
    });

    const mcpPost = async (body: unknown, token: string, sessionId?: string) => {
      const headers: Record<string, string> = {
        Host: 'apps.open-design.ai',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      return app.request('https://apps.open-design.ai/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    };

    // 1. Initialize & tools/list via PAT Bearer token
    const initRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'workbuddy', version: '5.9.4' },
        },
      },
      fullPat.token,
    );
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id')!;
    assert.ok(sid);

    const listToolsRes = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, fullPat.token, sid);
    assert.equal(listToolsRes.status, 200);
    const listedTools = ((await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.equal(listedTools.length, phase1Tools.length);
    assert.ok(listedTools.some((t) => t.name === 'opendesign_catalog'));
    // Former names are hidden compatibility aliases: not listed, still dispatchable below.
    assert.ok(!listedTools.some((t) => t.name === 'openmotion_game_catalog'));
    assert.ok(!listedTools.some((t) => t.name === 'openmotion_game_asset_search'));

    // 2. Call openmotion_game_catalog: list_templates with topEarning filter
    const catListRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'openmotion_game_catalog', arguments: { action: 'list_templates', topEarning: true, limit: 10 } },
      },
      fullPat.token,
      sid,
    );
    assert.equal(catListRes.status, 200);
    const catListBody = (await catListRes.json()) as { result: { isError?: boolean; structuredContent: any } };
    assert.notEqual(catListBody.result.isError, true);
    assert.equal(catListBody.result.structuredContent.total, 243);
    assert.equal(catListBody.result.structuredContent.templates.length, 10);

    const importedRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'opendesign_catalog', arguments: { kind: 'templates', action: 'list', genre: 'arcade', tag: 'platform-wechat' } },
      },
      fullPat.token,
      sid,
    );
    assert.equal(importedRes.status, 200);
    const { result: imported } = await importedRes.json();
    assert.notEqual(imported.isError, true);
    assert.equal(imported.structuredContent.total, 4);
    assert.ok(imported.structuredContent.templates.every(
      (card: { genreId: string; tagIds: string[] }) => card.genreId === 'arcade' && card.tagIds.includes('platform-wechat'),
    ));

    // 3. Call openmotion_game_catalog: get_template rejects withdrawn template
    const withdrawnRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'openmotion_game_catalog', arguments: { action: 'get_template', id: 'arrow-pop-clear' } },
      },
      fullPat.token,
      sid,
    );
    const withdrawnBody = (await withdrawnRes.json()) as { result: { isError?: boolean; structuredContent: any } };
    assert.equal(withdrawnBody.result.isError, true);
    assert.equal(withdrawnBody.result.structuredContent.error.status, 404);

    // 4. Call openmotion_game_catalog: list_kits & get_kit (text + binary)
    const kitsRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'openmotion_game_catalog', arguments: { action: 'list_kits' } },
      },
      fullPat.token,
      sid,
    );
    const kitsBody = (await kitsRes.json()) as { result: { structuredContent: { total: number; kits: Array<{ id: string }> } } };
    assert.equal(kitsBody.result.structuredContent.total, 4);

    const kitTextRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'openmotion_game_catalog', arguments: { action: 'get_kit', kitId: 'arcade-2d', path: 'logic.js' } },
      },
      fullPat.token,
      sid,
    );
    const kitTextBody = (await kitTextRes.json()) as { result: { structuredContent: { content?: string; binary?: boolean } } };
    assert.ok(typeof kitTextBody.result.structuredContent.content === 'string' && kitTextBody.result.structuredContent.content.length > 0);

    const kitBinRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'openmotion_game_catalog', arguments: { action: 'get_kit', kitId: 'characters', path: 'Knight.glb' } },
      },
      fullPat.token,
      sid,
    );
    const kitBinBody = (await kitBinRes.json()) as { result: { structuredContent: { binary?: boolean; url?: string } } };
    assert.equal(kitBinBody.result.structuredContent.binary, true);
    assert.equal(kitBinBody.result.structuredContent.url, 'https://apps.open-design.ai/api/games/kits/characters/Knight.glb');

    // 5. Call openmotion_game_asset_search (3D page 1 -> stateless cursor page 2, plus 2D)
    const search3dRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'openmotion_game_asset_search', arguments: { dimension: '3d', query: 'crate', limit: 2 } },
      },
      fullPat.token,
      sid,
    );
    const search3dBody = (await search3dRes.json()) as { result: { isError?: boolean; structuredContent: any } };
    assert.notEqual(search3dBody.result.isError, true);
    assert.equal(search3dBody.result.structuredContent.items.length, 2);
    assert.equal(search3dBody.result.structuredContent.items[0].id, 'polyhaven:wooden_crate');
    assert.equal(search3dBody.result.structuredContent.items[0].license, 'CC0');
    assert.ok(typeof search3dBody.result.structuredContent.nextCursor === 'string');

    // Stateless page 2 works on a completely fresh service instance with the cursor!
    const freshSearchService = new GameAssetSearchService({ fetcher: createMockAssetFetcher(fetchCalls) });
    const page2 = await freshSearchService.search({
      dimension: '3d',
      query: 'crate',
      limit: 2,
      cursor: search3dBody.result.structuredContent.nextCursor,
    });
    assert.equal(page2.offset, 2);
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].id, 'threedassets:medieval-shield');

    // 2D search returns allowlisted kenney/itchio/opengameart and drops non-HTTPS items
    const search2dRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'openmotion_game_asset_search', arguments: { dimension: '2d', query: 'platformer' } },
      },
      fullPat.token,
      sid,
    );
    const search2dBody = (await search2dRes.json()) as { result: { structuredContent: { items: Array<{ id: string }> } } };
    assert.deepEqual(
      search2dBody.result.structuredContent.items.map((i) => i.id).sort(),
      ['itchio:ansimuz/gothicvania', 'kenney:platformer-pack', 'opengameart:pixel-heart'],
    );
    // Zero cloud bandwidth proxying: only /v1/search JSON API was fetched, never asset binaries
    assert.ok(fetchCalls.every((u) => u.startsWith('https://3d.shep.bot/v1/search?')));

    // 6. Scope enforcement: PAT without assets:read is rejected on openmotion_game_asset_search
    const restrictedInit = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'restricted', version: '1.0' } },
      },
      restrictedPat.token,
    );
    const rSid = restrictedInit.headers.get('mcp-session-id')!;
    const deniedRes = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'openmotion_game_asset_search', arguments: { dimension: '2d', query: 'ui' } },
      },
      restrictedPat.token,
      rSid,
    );
    const deniedBody = (await deniedRes.json()) as { result: { isError?: boolean; structuredContent: any } };
    assert.equal(deniedBody.result.isError, true);
    assert.equal(deniedBody.result.structuredContent.error.code, 'INSUFFICIENT_SCOPE');

    // 7. OpenDesign Kernel v2 opendesign_catalog reaches the same services.
    let callId = 100;
    const catalogCall = async (args: Record<string, unknown>, token = fullPat.token, session = sid) => {
      const res = await mcpPost(
        { jsonrpc: '2.0', id: callId++, method: 'tools/call', params: { name: 'opendesign_catalog', arguments: args } },
        token,
        session,
      );
      return ((await res.json()) as { result: { isError?: boolean; structuredContent: any } }).result;
    };

    const kernelList = await catalogCall({ kind: 'templates', action: 'list', studio: 'game', topEarning: true, limit: 10 });
    assert.notEqual(kernelList.isError, true);
    assert.equal(kernelList.structuredContent.kind, 'templates');
    assert.equal(kernelList.structuredContent.studio, 'game');
    assert.deepEqual(kernelList.structuredContent.templates, catListBody.result.structuredContent.templates);

    const kernelWithdrawn = await catalogCall({ kind: 'templates', action: 'get', id: 'arrow-pop-clear' });
    assert.equal(kernelWithdrawn.isError, true);

    const kernelKits = await catalogCall({ kind: 'kits', action: 'list' });
    assert.equal(kernelKits.structuredContent.total, 4);
    const kernelKitFile = await catalogCall({ kind: 'kits', action: 'get', id: 'arcade-2d', referencePath: 'logic.js' });
    assert.notEqual(kernelKitFile.isError, true);
    assert.equal(kernelKitFile.structuredContent.action, 'get_kit');

    const kernel3d = await catalogCall({ kind: 'models_3d', action: 'search', query: 'crate', limit: 2 });
    assert.deepEqual(
      kernel3d.structuredContent.items.map((i: { id: string }) => i.id),
      search3dBody.result.structuredContent.items.map((i: { id: string }) => i.id),
    );
    const kernel2d = await catalogCall({ kind: 'models_2d', action: 'search', query: 'platformer' });
    assert.deepEqual(
      kernel2d.structuredContent.items.map((i: { id: string }) => i.id).sort(),
      ['itchio:ansimuz/gothicvania', 'kenney:platformer-pack', 'opengameart:pixel-heart'],
    );
    assert.equal((await catalogCall({ kind: 'models_3d', action: 'search', query: 'crate', limit: 49 })).isError, true);

    const kernelWorkflows = await catalogCall({ kind: 'workflows', action: 'list' });
    assert.ok(kernelWorkflows.structuredContent.workflows.some((w: { uri: string }) => w.uri === 'opendesign://workflow/game/start'));
    const kernelStart = await catalogCall({ kind: 'workflows', action: 'get', id: 'game/start' });
    assert.equal(kernelStart.structuredContent.uri, 'opendesign://workflow/game/start');
    assert.match(kernelStart.structuredContent.text, /opendesign_catalog/);

    const otherStudio = await catalogCall({ kind: 'templates', action: 'list', studio: 'design' });
    assert.equal(otherStudio.isError, true);
    assert.equal(otherStudio.structuredContent.error.code, 'INVALID_ARGUMENT');

    const kernelDenied = await catalogCall({ kind: 'models_2d', action: 'search', query: 'ui' }, restrictedPat.token, rSid);
    assert.equal(kernelDenied.isError, true);
    assert.equal(kernelDenied.structuredContent.error.code, 'INSUFFICIENT_SCOPE');
    const kernelAllowed = await catalogCall({ kind: 'kits', action: 'list' }, restrictedPat.token, rSid);
    assert.notEqual(kernelAllowed.isError, true);
  });

  it('validates strict domain allowlists across all 10 free 2D/3D asset providers and rejects spoofed URLs', () => {
    assert.equal(FREE_GAME_ASSET_ALL_PROVIDERS.length, 10);

    const validCases: Array<[Record<string, unknown>, 'model' | 'sprite' | 'ui']> = [
      [{ id: 'polyhaven:chair', provider: 'polyhaven', url: 'https://polyhaven.com/a/chair', thumbnailUrl: 'https://cdn.polyhaven.com/t.png' }, 'model'],
      [{ id: 'polyfork:crate', provider: 'polyfork', url: 'https://polyfork.dev/asset/crate', thumbnailUrl: 'https://polyfork.dev/t.png' }, 'model'],
      [{ id: 'threedassets:tree', provider: 'threedassets', url: 'https://3dassets.dev/assets/tree', thumbnailUrl: 'https://cdn.3dassets.dev/t.png' }, 'model'],
      [{ id: 'grab3d:car', provider: 'grab3d', url: 'https://grab3d.com/models/vehicles/car/', thumbnailUrl: 'https://grab3d.com/t.png' }, 'model'],
      [{ id: 'blenderkit:lamp', provider: 'blenderkit', url: 'https://www.blendkit.com/asset-gallery-detail/lamp/', thumbnailUrl: 'https://public.blenderkit.com/t.png' }, 'model'],
      [{ id: 'gazebofuel:robot', provider: 'gazebofuel', url: 'https://app.gazebosim.org/owner/models/robot', thumbnailUrl: 'https://fuel.gazebosim.org/t.png' }, 'model'],
      [{ id: 'wikimediacommons:statue', provider: 'wikimediacommons', url: 'https://commons.wikimedia.org/wiki/File:Statue.glb', thumbnailUrl: 'https://thumb.wikimedia.org/t.png' }, 'model'],
      [{ id: 'opengameart:sword', provider: 'opengameart', url: 'https://opengameart.org/content/sword', thumbnailUrl: 'https://opengameart.org/t.png' }, 'sprite'],
      [{ id: 'kenney:ui-pack', provider: 'kenney', url: 'https://kenney.nl/assets/ui-pack', thumbnailUrl: 'https://kenney.nl/t.png' }, 'ui'],
      [{ id: 'itchio:creator/pack', provider: 'itchio', url: 'https://creator.itch.io/pack', thumbnailUrl: 'https://img.itch.zone/t.png' }, 'sprite'],
    ];
    for (const [row, kind] of validCases) {
      const links = validateFreeAssetListingLinks(row, kind);
      assert.ok(links, `Expected valid allowlisted links for ${String(row.provider)}`);
    }

    // A BlenderKit row exactly as the live upstream catalog returns it (2026-11-30): the page host is
    // www.blendkit.com, which www.blenderkit.com now redirects to. It must survive validation.
    const liveBlenderKitRow = {
      id: 'blenderkit:7bea2b93-30ac-4ee2-8414-c5e1f712911e',
      provider: 'blenderkit',
      url: 'https://www.blendkit.com/asset-gallery-detail/7bea2b93-30ac-4ee2-8414-c5e1f712911e/',
      thumbnailUrl: 'https://public.blenderkit.com/thumbnails/assets/8c2e3c079b2740348a466bf501b8a5f6/files/thumbnail_2fa6891f-27bc-4104-86a2-6f246b0be5d4.jpg',
    };
    assert.deepEqual(validateFreeAssetListingLinks(liveBlenderKitRow, 'model'), {
      sourceUrl: liveBlenderKitRow.url,
      thumbnailUrl: liveBlenderKitRow.thumbnailUrl,
    });

    // Disallowed hosts, non-HTTPS, credentialed URLs, explicit ports, and provider mismatch must all return null
    const invalidCases: Array<[Record<string, unknown>, 'model' | 'sprite' | 'ui']> = [
      [{ id: 'polyhaven:chair', provider: 'polyhaven', url: 'https://evil.com/a/chair', thumbnailUrl: 'https://cdn.polyhaven.com/t.png' }, 'model'],
      [{ id: 'polyhaven:chair', provider: 'polyhaven', url: 'http://polyhaven.com/a/chair', thumbnailUrl: 'https://cdn.polyhaven.com/t.png' }, 'model'],
      [{ id: 'kenney:ui-pack', provider: 'kenney', url: 'https://kenney.nl/assets/ui-pack', thumbnailUrl: 'https://kenney.nl:8443/t.png' }, 'ui'],
      [{ id: 'kenney:ui-pack', provider: 'kenney', url: 'https://user:pass@kenney.nl/assets/ui-pack', thumbnailUrl: 'https://kenney.nl/t.png' }, 'ui'],
      [{ id: 'itchio:creator/pack', provider: 'itchio', url: 'https://evil.com/pack', thumbnailUrl: 'https://img.itch.zone/t.png' }, 'sprite'],
    ];
    for (const [row, kind] of invalidCases) {
      assert.equal(validateFreeAssetListingLinks(row, kind), null);
    }
  });
});

describe('OpenGame Stage 1 — Asset search cursor limits', () => {
  it('round-trips the cursor for every maximum-length query through the decoder and the public schema', () => {
    for (const tool of [
      phase1Tools.find((candidate) => candidate.name === 'opendesign_catalog'),
      legacyGameCatalogTools.find((candidate) => candidate.name === 'openmotion_game_asset_search'),
    ]) {
      assert.ok(tool);
      const schema = (tool.inputSchema as { properties: Record<string, { maxLength?: number }> }).properties;
      assert.equal(schema.query.maxLength, GAME_ASSET_SEARCH_MAX_QUERY_LENGTH);
      assert.equal(schema.cursor.maxLength, GAME_ASSET_SEARCH_CURSOR_MAX_LENGTH);
    }

    const longestProvider = [...FREE_GAME_ASSET_ALL_PROVIDERS].sort((a, b) => b.length - a.length)[0];
    const n = GAME_ASSET_SEARCH_MAX_QUERY_LENGTH;
    const queries: Array<[string, string]> = [
      ['ASCII', 'a'.repeat(n)],
      ['Chinese', '游'.repeat(n)],
      ['emoji (surrogate pairs)', '🎮'.repeat(n / 2)],
      ['JSON-escaped control characters', '\u0001'.repeat(n)],
      ['lone surrogates', '\ud800'.repeat(n)],
    ];
    for (const [label, q] of queries) {
      assert.equal(q.length, n, label);
      const state = { v: 1 as const, d: '3d' as const, q, k: 'sprite' as const, p: longestProvider, o: 1000 };
      const cursor = encodeAssetSearchCursor(state);
      assert.ok(cursor.length <= GAME_ASSET_SEARCH_CURSOR_MAX_LENGTH, `${label}: ${cursor.length} > ${GAME_ASSET_SEARCH_CURSOR_MAX_LENGTH}`);
      assert.deepEqual(decodeAssetSearchCursor(cursor), state, label);
    }

    assert.throws(() => decodeAssetSearchCursor('A'.repeat(GAME_ASSET_SEARCH_CURSOR_MAX_LENGTH + 1)), /cursor/i);
  });
});

describe('OpenGame Stage 1 — OAuth Consent De-Biasing, WorkBuddy OAuth, Redirects & Docker Packaging', () => {
  it('removes video-only bias from OAuth consent copy while preserving exact existing scopes', () => {
    const html = renderOAuthConsentHtml({
      clientName: 'WorkBuddy',
      redirectUri: 'workbuddy://oauth/callback',
      workspaceName: 'OpenGame Lab',
      scopes: [...DEFAULT_PAT_SCOPES],
      formAction: '/oauth/authorize',
      hiddenFields: { consent_token: 'tok-1' },
    });

    assert.ok(html.includes('授权 WorkBuddy 连接 OpenDesign 云端 MCP'));
    assert.ok(html.includes('查看并编辑当前工作区的创作项目'));
    assert.ok(html.includes('检索 2D/3D 免费素材库'));
    assert.ok(!html.includes('视频项目'), 'Consent page must not carry video-only bias');
    assert.ok(!html.includes('渲染导出视频'), 'Consent page must not carry video-only export bias');
    assert.deepEqual([...DEFAULT_PAT_SCOPES], [
      'projects:read',
      'projects:write',
      'assets:read',
      'assets:write',
      'exports:write',
      'media:generate',
      'mcp:tools',
    ]);
  });

  it('supports WorkBuddy native URI schemes in OAuth 2.1 DCR + PKCE + /mcp Origin checks and /.well-known AS metadata alias', async () => {
    assert.equal(isAllowedNativeAppScheme('workbuddy:'), true);
    assert.equal(isAllowedNativeAppScheme('workbuddy-ai:'), true);
    assert.equal(isAllowedOAuthRedirectUri('workbuddy://oauth/callback'), true);
    assert.equal(isAllowedOAuthRedirectUri('workbuddy-ai://mcp/callback'), true);
    assert.equal(isAllowedMcpOrigin('workbuddy://app', ['apps.open-design.ai'], []), true);

    const { app, config, authStore, authCache } = await createMockApiFixture({
      authMode: 'dev',
      appPublicOrigin: 'https://apps.open-design.ai',
    });

    // Well-known path-suffixed RFC 8414 metadata
    const asMetaRes = await app.request('https://apps.open-design.ai/.well-known/oauth-authorization-server/mcp');
    assert.equal(asMetaRes.status, 200);
    const asMeta = (await asMetaRes.json()) as { registration_endpoint: string; token_endpoint: string };
    assert.equal(asMeta.registration_endpoint, 'https://apps.open-design.ai/oauth/register');

    // DCR with workbuddy:// redirect URI
    const regRes = await app.request('https://apps.open-design.ai/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'WorkBuddy Desktop',
        redirect_uris: ['workbuddy://oauth/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = (await regRes.json()) as { client_id: string };

    // Authorize + PKCE exchange
    const codeVerifier = 'v'.repeat(48);
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const authRoutes = createAuthRoutes({ config, store: authStore, cache: authCache });
    const consentGet = await authRoutes.request(
      `https://apps.open-design.ai/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent('workbuddy://oauth/callback')}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://apps.open-design.ai/mcp')}`,
    );
    assert.equal(consentGet.status, 200);
    const consentHtml = await consentGet.text();
    const consentTokenMatch = consentHtml.match(/name="consent_token" value="([^"]+)"/);
    assert.ok(consentTokenMatch);

    const approveRes = await authRoutes.request('https://apps.open-design.ai/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        consent_token: consentTokenMatch[1],
        client_id: reg.client_id,
        redirect_uri: 'workbuddy://oauth/callback',
        response_type: 'code',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: 'https://apps.open-design.ai/mcp',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(approveRes.status, 302);
    const callbackUrl = new URL(approveRes.headers.get('location')!);
    assert.equal(callbackUrl.protocol, 'workbuddy:');
    const code = callbackUrl.searchParams.get('code');
    assert.ok(code);

    const tokenRes = await authRoutes.request('https://apps.open-design.ai/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: 'workbuddy://oauth/callback',
        code_verifier: codeVerifier,
        client_id: reg.client_id,
        resource: 'https://apps.open-design.ai/mcp',
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = (await tokenRes.json()) as { access_token: string };
    assert.ok(tokenBody.access_token.startsWith('om_oat_'));
  });

  it('handles APP_REDIRECT_FROM_HOSTS 301 redirect (app. -> apps.) and /game -> /studios/game 301 redirect without hardcoding', async () => {
    const { app } = await createMockApiFixture({
      authMode: 'oidc',
      appPublicOrigin: 'https://apps.open-design.ai',
      redirectFromHosts: 'app.open-design.ai, legacy.open-design.ai',
    });

    // Legacy host 301 preserves path + query
    const hostRedirect = await app.request('https://app.open-design.ai/studios/game?topEarning=1', {
      headers: { Host: 'app.open-design.ai' },
    });
    assert.equal(hostRedirect.status, 301);
    assert.equal(hostRedirect.headers.get('location'), 'https://apps.open-design.ai/studios/game?topEarning=1');

    assert.equal(hostRedirect.headers.get('cache-control'), 'public, max-age=300');
    for (const [method, path, status] of [
      ['GET', '/auth/callback', 301],
      ['GET', '//auth/callback', 301],
      ['POST', '/auth/logout', 308],
    ] as const) {
      const redirect = await app.request(`https://app.open-design.ai${path}`, {
        method,
        headers: { Host: 'app.open-design.ai' },
      });
      assert.equal(redirect.status, status);
      assert.equal(redirect.headers.get('cache-control'), 'no-store');
    }

    // A network-path reference in the request path must never replace the configured destination origin
    for (const hostilePath of ['//attacker.example/path?x=1', '///attacker.example/path?x=1', '/%2F/attacker.example/path?x=1']) {
      const hostile = await app.request(`https://app.open-design.ai${hostilePath}`, {
        headers: { Host: 'app.open-design.ai' },
      });
      assert.equal(hostile.status, 301);
      const location = new URL(hostile.headers.get('location') ?? '');
      assert.equal(location.origin, 'https://apps.open-design.ai', `${hostilePath} escaped to ${location.href}`);
      assert.equal(location.search, '?x=1');
    }

    // Writes keep their method and body: 308 for anything other than GET/HEAD, 301 for navigations
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const write = await app.request('https://app.open-design.ai/mcp?session=1', {
        method,
        headers: { Host: 'app.open-design.ai', 'Content-Type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      });
      assert.equal(write.status, 308, `${method} should be redirected with 308`);
      assert.equal(write.headers.get('location'), 'https://apps.open-design.ai/mcp?session=1');
    }
    const headRedirect = await app.request('https://app.open-design.ai/studios/game', {
      method: 'HEAD',
      headers: { Host: 'app.open-design.ai' },
    });
    assert.equal(headRedirect.status, 301);

    // Health probes are never redirected
    const healthRes = await app.request('https://app.open-design.ai/api/health/live', {
      headers: { Host: 'app.open-design.ai' },
    });
    assert.equal(healthRes.status, 200);

    // /game and /game/* redirect 301 to /studios/game preserving query and subpath
    const gameRootRedirect = await app.request('https://apps.open-design.ai/game?tab=top', {
      headers: { Host: 'apps.open-design.ai' },
    });
    assert.equal(gameRootRedirect.status, 301);
    assert.equal(gameRootRedirect.headers.get('location'), '/studios/game?tab=top');

    const gameSubRedirect = await app.request('https://apps.open-design.ai/game/play/catch-goose-3d?mobile=1', {
      headers: { Host: 'apps.open-design.ai' },
    });
    assert.equal(gameSubRedirect.status, 301);
    assert.equal(gameSubRedirect.headers.get('location'), '/studios/game/play/catch-goose-3d?mobile=1');
  });

  it('refuses a static play origin that shares the app host or sits under it', () => {
    const base = {
      NODE_ENV: 'test',
      APP_PUBLIC_ORIGIN: 'https://apps.open-design.ai',
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
      REDIS_URL: 'redis://127.0.0.1:6379',
      AUTH_MODE: 'dev',
      MODEL_GATEWAY_MODE: 'mock',
    };
    for (const origin of [
      'https://apps.open-design.ai',
      'https://apps.open-design.ai:8443',
      'https://play.apps.open-design.ai',
      'http://play.open-design.ai',
      'https://play.open-design.ai/games',
    ]) {
      assert.throws(() => parseConfig({ ...base, GAME_PLAY_PUBLIC_ORIGIN: origin }), /INVALID_CONFIG \(GAME_PLAY_PUBLIC_ORIGIN\)/, origin);
    }
    assert.equal(parseConfig({ ...base, GAME_PLAY_PUBLIC_ORIGIN: 'https://play.open-design.ai' }).GAME_PLAY_PUBLIC_ORIGIN, 'https://play.open-design.ai');
    assert.equal(parseConfig({ ...base, GAME_PLAY_PUBLIC_ORIGIN: '' }).GAME_PLAY_PUBLIC_ORIGIN, undefined);
    // Local development may use two loopback ports.
    assert.ok(parseConfig({ ...base, APP_PUBLIC_ORIGIN: 'http://127.0.0.1:4173', GAME_PLAY_PUBLIC_ORIGIN: 'http://localhost:8787' }));
  });

  it('passes every reference ConfigMap key and the game/redirect variables through to the API process', async () => {
    const k8sDir = path.join(REPO_ROOT, 'deploy/k8s');
    const configmap = await readFile(path.join(k8sDir, 'configmap.yaml'), 'utf8');
    const workloads = (await Promise.all(
      (await readdir(k8sDir))
        .filter((file) => file.endsWith('.yaml') && file !== 'configmap.yaml')
        .map((file) => readFile(path.join(k8sDir, file), 'utf8')),
    )).join('\n');
    const referenced = new Set([...workloads.matchAll(/key:\s*([A-Z][A-Z0-9_]+)/g)].map((match) => match[1]));
    const keys = [...configmap.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((match) => match[1]);
    assert.ok(keys.includes('GAME_PLAY_PUBLIC_ORIGIN') && keys.includes('APP_REDIRECT_FROM_HOSTS'));
    assert.deepEqual(keys.filter((key) => !referenced.has(key)), [], 'ConfigMap keys that no workload reads');

    const compose = await readFile(path.join(REPO_ROOT, 'deploy/docker-compose.yml'), 'utf8');
    const apiStart = compose.indexOf('\n  api:\n');
    assert.ok(apiStart >= 0, 'compose must define the api service');
    const nextService = compose.slice(apiStart + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    const apiService = nextService >= 0 ? compose.slice(apiStart, apiStart + 1 + nextService) : compose.slice(apiStart);
    for (const key of ['GAME_PLAY_PUBLIC_ORIGIN', 'APP_REDIRECT_FROM_HOSTS']) {
      assert.ok(apiService.includes(`\n      ${key}: \${${key}:-}`), `compose api service must forward ${key}`);
    }
  });

  it('packages game templates, game-downloads.json, game-kits, skills, and install guide in deploy/Dockerfile and .dockerignore', async () => {
    const dockerfile = await readFile(path.join(REPO_ROOT, 'deploy/Dockerfile'), 'utf8');
    const dockerignore = await readFile(path.join(REPO_ROOT, '.dockerignore'), 'utf8');

    assert.ok(dockerfile.includes('COPY templates/game-downloads.json ./templates/game-downloads.json'));
    assert.ok(dockerfile.includes('COPY templates/game-kits/ ./templates/game-kits/'));
    assert.ok(dockerfile.includes('COPY templates/games/ ./templates/games/'));
    assert.ok(dockerfile.includes('COPY skills/ ./skills/'));
    assert.ok(dockerfile.includes('docs/install.md'));
    assert.doesNotMatch(dockerignore, /^templates\/games$/m);
    assert.doesNotMatch(dockerignore, /^templates\/game-kits$/m);

    // Sanity check: GameCatalogService loads directly from REPO_ROOT with 375 listed templates
    const svc = new GameCatalogService({ runtimeRoot: REPO_ROOT });
    const list = await svc.listTemplates();
    assert.equal(list.total, 375);
    assert.equal(list.topEarningCount, 243);
    assert.equal(list.kits.length, 4);
  });
});
