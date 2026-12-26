import { Button } from 'open-design-ui/button';
import { useEffect, useState } from 'react';
import { designSystemAsset, platformIcons } from '../../../packages/design-system/index.js';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useNearViewport } from '../hooks/useNearViewport';
import { useToast } from '../hooks/useToast';
import { useI18n, useRouteDocumentTitle } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { AssetHoverVideo } from './AssetHoverVideo';
import { McpClientAvatar } from './McpClientAvatar';
import { McpHeroAmbientCanvas } from './McpHeroAmbientCanvas';
import { GameAgentLaunchModal, type GameAgentLaunchTarget } from './game/GameAgentLaunchModal';
import { communityBriefFor, communityGames } from './game/gameCatalog';
import { reportOpenGameMcpGuideClick } from './game/gameTracking';
import { gameMcpClients, type GameMcpClientId } from './mcpClients';
import './superAgentPromptPage.css';

const FEATURED_LOCAL_AGENTS: readonly GameMcpClientId[] = [
  'codex',
  'claude',
  'cursor',
  'deepseek',
  'workbuddy',
  'doubao',
];

const FEATURED_SHOWCASE_ID = 'community-papertrails';
const FEATURED_SHOWCASE_GAME = communityGames.find(game => game.id === FEATURED_SHOWCASE_ID) ?? communityGames[0];
const FEATURED_VIDEO_URL = '';

/** Publish targets supported by the current OpenGame porting guides (skills/openmotion-game/SKILL.md). */
const PUBLISH_PLATFORM_MARKS: ReadonlyArray<{
  key: string;
  name: string;
  translate: boolean;
  icon?: keyof typeof platformIcons;
  badge: string;
}> = [
  { key: 'wechat', name: 'WeChat Mini Game', translate: true, icon: 'wechat', badge: '微' },
  { key: 'taptap', name: 'TapTap H5', translate: false, badge: 'Tap' },
];

function useLoopingDemoPlayback() {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const visible = useNearViewport(stage, true, { rootMargin: '0px' });
  const [canPlay, setCanPlay] = useState(false);

  useEffect(() => {
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const sync = () => {
      setCanPlay(!document.hidden && !reducedMotion?.matches);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    reducedMotion?.addEventListener('change', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      reducedMotion?.removeEventListener('change', sync);
    };
  }, []);

  return { setStage, shouldPlay: visible && canPlay };
}

/**
 * Single-screen SuperAgent Cloud Preview & Local MCP Onboarding Page.
 * Keeps Stage 1 lightweight while showcasing a live looping community game highlight
 * with one-click Remix and direct Cloud MCP setup for local Agents.
 */
export function SuperAgentPromptPage({
  onOpenMcpPage,
  onOpenAccountTokens,
}: {
  onOpenMcpPage: () => void;
  onOpenAccountTokens: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const [launchTarget, setLaunchTarget] = useState<GameAgentLaunchTarget | null>(null);
  const [selectedClient, setSelectedClient] = useState<GameMcpClientId>('codex');
  const { setStage, shouldPlay } = useLoopingDemoPlayback();
  useRouteDocumentTitle(`${t('Super Agent')} — OpenDesign`);

  const featuredClients = FEATURED_LOCAL_AGENTS
    .map(id => gameMcpClients.find(client => client.id === id))
    .filter((client): client is (typeof gameMcpClients)[number] => Boolean(client));

  const featuredTitle = FEATURED_SHOWCASE_GAME
    ? (FEATURED_SHOWCASE_GAME.i18n?.[locale]?.title ?? FEATURED_SHOWCASE_GAME.title)
    : '';

  const openConnectModal = (clientId: GameMcpClientId = 'codex') => {
    setSelectedClient(clientId);
    reportOpenGameMcpGuideClick('super_agent_prompt', clientId);
    setLaunchTarget({ kind: 'connect', entrySource: 'super_agent_prompt' });
  };

  const openFeaturedRemixModal = () => {
    if (!FEATURED_SHOWCASE_GAME) return;
    reportOpenGameMcpGuideClick('super_agent_prompt', selectedClient);
    setLaunchTarget({
      kind: 'community-remix',
      game: FEATURED_SHOWCASE_GAME,
      structuredBrief: communityBriefFor(FEATURED_SHOWCASE_GAME),
    });
  };

  return (
    <main className="om-superagent-prompt-page" data-testid="superagent-local-mcp-prompt">
      <McpHeroAmbientCanvas clientId={selectedClient} />

      <section className="om-superagent-stage" aria-labelledby="superagent-prompt-title">
        <div className="om-superagent-copy">
          <div className="om-superagent-status-pill">
            <span className="om-superagent-status-dot" aria-hidden="true" />
            <span>{t('Cloud SuperAgent · Coming Soon')}</span>
          </div>

          <h1 id="superagent-prompt-title" className="om-superagent-hero-title">
            {t('Chat to build playable games')}
          </h1>

          <p className="om-superagent-prompt-lead">
            {t('Cloud chat creation is coming soon. Connect Cloud MCP to build games in your local Agent today:')}
          </p>

          <ul className="om-superagent-points">
            <li>
              <span className="om-superagent-point-icon" aria-hidden="true">
                <RemixIcon name="apps-2-line" size={15} />
              </span>
              <span className="om-superagent-point-text">
                <strong>{t('300+ templates')}</strong>
                <span>{t('— Remix hit mini-games into your own in minutes')}</span>
              </span>
            </li>
            <li>
              <span className="om-superagent-point-icon" aria-hidden="true">
                <RemixIcon name="palette-line" size={15} />
              </span>
              <span className="om-superagent-point-text">
                <strong>{t('Free assets + AI media')}</strong>
                <span>{t('— Art, music, sound effects, and voice ready on demand')}</span>
              </span>
            </li>
            <li>
              <span className="om-superagent-point-icon" aria-hidden="true">
                <RemixIcon name="global-line" size={15} />
              </span>
              <span className="om-superagent-point-text">
                <strong>{t('Playtest & ship')}</strong>
                <span>{t('— Preview as you build and publish to WeChat & TapTap')}</span>
              </span>
            </li>
          </ul>

          <div className="om-superagent-prompt-actions">
            <Button
              type="button"
              variant="ghost"
              className="om-button om-superagent-cta-primary h-auto"
              data-primary
              data-testid="superagent-configure-mcp-btn"
              onClick={() => openConnectModal('codex')}
            >
              <RemixIcon name="plug-line" size={16} />
              <span>{t('Configure Cloud MCP')}</span>
            </Button>
            <Button
              type="button"
              variant="plain"
              className="om-superagent-cta-link"
              data-testid="superagent-open-guide-btn"
              onClick={() => {
                reportOpenGameMcpGuideClick('super_agent_prompt');
                onOpenMcpPage();
              }}
            >
              <span>{t('Open full MCP guide')}</span>
              <RemixIcon name="arrow-right-s-line" size={16} />
            </Button>
          </div>

          <div className="om-superagent-agent-strip" aria-label={t('Choose your local Agent')}>
            <span className="om-superagent-agent-label">{t('Connect today with')}</span>
            <div className="om-superagent-agent-list">
              {featuredClients.map(client => (
                <Button
                  key={client.id}
                  type="button"
                  variant="plain"
                  className="om-superagent-agent-chip"
                  data-testid={`superagent-client-chip-${client.id}`}
                  onClick={() => openConnectModal(client.id)}
                >
                  <span className="om-superagent-agent-ico" aria-hidden="true">
                    <McpClientAvatar client={client} inDock />
                  </span>
                  <span>{t(client.name)}</span>
                </Button>
              ))}
            </div>
          </div>
        </div>

        {FEATURED_SHOWCASE_GAME && (
          <aside className="om-superagent-visual-card" aria-label={t('Featured playable template')}>
            <div className="om-superagent-visual-head">
              <div className="om-superagent-featured-meta">
                <strong className="om-superagent-featured-name">{featuredTitle}</strong>
                {FEATURED_SHOWCASE_GAME.external?.author && (
                  <span className="om-superagent-featured-author">{FEATURED_SHOWCASE_GAME.external.author}</span>
                )}
              </div>
              <span className="om-superagent-live-tag">
                <span className="om-superagent-live-dot" aria-hidden="true" />
                <span>{t('Live gameplay')}</span>
              </span>
            </div>

            <div className="om-superagent-demo-stage" ref={setStage}>
              {FEATURED_SHOWCASE_GAME.cover && (
                <img
                  className="om-superagent-demo-poster"
                  src={FEATURED_SHOWCASE_GAME.cover}
                  alt={featuredTitle}
                  draggable={false}
                />
              )}
              {shouldPlay && FEATURED_SHOWCASE_GAME.id === FEATURED_SHOWCASE_ID && (
                <AssetHoverVideo src={FEATURED_VIDEO_URL} />
              )}
            </div>

            <div className="om-superagent-visual-footer">
              <div className="om-superagent-footer-platforms">
                <span className="om-superagent-stage-footer-label">{t('Publish to')}</span>
                <div className="om-superagent-stage-platforms">
                  {PUBLISH_PLATFORM_MARKS.map(item => {
                    const label = item.translate ? t(item.name) : item.name;
                    return (
                      <span key={item.key} className="om-superagent-platform-pill">
                        {item.icon ? (
                          <img src={designSystemAsset(platformIcons[item.icon])} alt="" draggable={false} />
                        ) : (
                          <span className="om-superagent-platform-badge" aria-hidden="true">{item.badge}</span>
                        )}
                        <span>{label}</span>
                      </span>
                    );
                  })}
                </div>
              </div>

              <Button
                type="button"
                variant="ghost"
                className="om-button om-superagent-remix-btn h-auto"
                data-primary
                data-testid="superagent-featured-remix-btn"
                onClick={openFeaturedRemixModal}
              >
                <RemixIcon name="sparkling-line" size={15} />
                <span>{t('Remix this game')}</span>
              </Button>
            </div>
          </aside>
        )}
      </section>

      {launchTarget && (
        <GameAgentLaunchModal
          target={launchTarget}
          initialClient={selectedClient}
          onClose={() => setLaunchTarget(null)}
          onOpenAccountTokens={() => {
            setLaunchTarget(null);
            onOpenAccountTokens();
          }}
          onNotify={(message, tone) => toast.showToast(message, tone, 'feedback')}
        />
      )}

      <StudioToastViewport {...toast} />
    </main>
  );
}
