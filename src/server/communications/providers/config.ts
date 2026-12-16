import 'server-only';

export const communicationFeatures = [
  'chat', 'realtime', 'media_upload', 'media_download', 'export', 'push', 'ptt_live', 'ptt_replay', 'sos',
] as const;

export type CommunicationFeature = (typeof communicationFeatures)[number];

type Environment = Readonly<Record<string, string | undefined>>;
const railwayUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function communicationFeatureEnabled(feature: CommunicationFeature, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return communicationFeatures.includes(feature) && env[`ERP_COMM_${feature.toUpperCase()}_ENABLED`] === 'true';
}

export function manualCommunicationModeEnabled(env: Environment = process.env): boolean {
  return env.ERP_COMM_MANUAL_COST_ENABLED === 'true';
}

export function manualCommunicationDeployment(env: Environment = process.env) {
  if (!manualCommunicationModeEnabled(env)) return null;
  const service = env.RAILWAY_SERVICE_ID;
  const environment = env.RAILWAY_ENVIRONMENT_ID;
  const deployment = env.RAILWAY_DEPLOYMENT_ID;
  if (!service || !railwayUuid.test(service) || !environment || !railwayUuid.test(environment) ||
      !deployment || !railwayUuid.test(deployment)) return null;
  return {
    hostServiceId: service.toLowerCase(),
    hostEnvironmentId: environment.toLowerCase(),
    hostDeploymentId: deployment.toLowerCase(),
  };
}

export function pttRelayModeSelected() {
  return process.env.ERP_COMM_PTT_RELAY_ENABLED === 'true';
}

export function chatPilotRefreshConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return !manualCommunicationModeEnabled(env)
    && communicationFeatureEnabled("chat", env)
    && env.ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED === "true"
    && env.ERP_COMM_CHAT_PILOT_AUTO_REFRESH_ENABLED === "true";
}
