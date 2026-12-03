import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ConnectionError } from './connection.mjs';
import { createDmsPilotClient } from './dms-pilot.mjs';
import { createEmployeeAdmissionAdapter } from './employee-lifecycle-admission.mjs';
import { createEmployeeNativeFiling } from './employee-lifecycle-native.mjs';
import { readEmployeeLifecyclePolicy } from './employee-lifecycle-policy.mjs';
import { openEmployeeLifecycleStore } from './employee-lifecycle-store.mjs';
import { createEmployeeLifecycle, registerEmployeeFolder } from './employee-lifecycle.mjs';

const graphId = /^[A-Za-z0-9_!-]{1,256}$/;
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startEmployeeLifecycle({ env, graphConfig, graph, pilot, shutdown, report }) {
  if (env.EMPLOYEE_LIFECYCLE_ENABLED !== '1') {
    report('employee_lifecycle_disabled');
    return;
  }
  const expiresAt = Date.parse(env.EMPLOYEE_LIFECYCLE_UNTIL ?? '');
  const config = {
    campaignId: env.EMPLOYEE_LIFECYCLE_CAMPAIGN_ID,
    folderId: env.EMPLOYEE_LIFECYCLE_FOLDER_ID,
    companyId: pilot?.companyId,
    branchId: null,
    authUserId: pilot?.authUserId,
    expiresAt,
  };
  const stateFile = env.EMPLOYEE_LIFECYCLE_DB_FILE ?? '';
  const policyFile = env.EMPLOYEE_LIFECYCLE_POLICY_FILE ?? '';
  const signatureFile = env.EMPLOYEE_LIFECYCLE_SIGNATURE_FILE ?? '';
  if (!pilot?.continuous || pilot.agentCenterAdmission || pilot.employerCompanyIds ||
      config.companyId !== 1 || !guid.test(config.campaignId ?? '') ||
      !graphId.test(config.folderId ?? '') || [graphConfig.sourceId, graphConfig.indexId].includes(config.folderId) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt - Date.now() > 86_400_000 ||
      ![stateFile, policyFile, signatureFile].every(isAbsolute)) {
    throw new ConnectionError('employee_lifecycle_scope_or_configuration_invalid');
  }
  const policy = readEmployeeLifecyclePolicy({
    bytes: readFileSync(policyFile), signature: readFileSync(signatureFile),
    publicKey: env.EMPLOYEE_LIFECYCLE_POLICY_PUBLIC_KEY, scope: config,
  });
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(expiresAt - Date.now())]);
  const store = openEmployeeLifecycleStore(stateFile, config);
  try {
    if (store.getControl().paused) {
      report('employee_lifecycle_paused');
      return;
    }
    const fileAuth = env.EMPLOYEE_LIFECYCLE_FILING_AUTH_USER_ID;
    const fileEmail = env.EMPLOYEE_LIFECYCLE_FILING_EMAIL;
    const filePassword = env.EMPLOYEE_LIFECYCLE_FILING_PASSWORD;
    const configuredFiling = !!(fileAuth || fileEmail || filePassword);
    if (configuredFiling && (!guid.test(fileAuth ?? '') || !fileEmail || !filePassword ||
        fileAuth === config.authUserId)) throw new ConnectionError('employee_lifecycle_filing_identity_invalid');
    const clientFor = identity => createDmsPilotClient(identity, { shutdown: signal });
    const admission = () => createEmployeeAdmissionAdapter({ config, graph, signal, client: clientFor(pilot) });
    const filing = () => configuredFiling ? createEmployeeNativeFiling({
      client: clientFor({ continuous: true, authUserId: fileAuth, email: fileEmail, password: filePassword }),
      authUserId: fileAuth, intakeAuthUserId: config.authUserId, scope: config,
    }) : null;
    const native = filing();
    const files = await registerEmployeeFolder({ graph, store, config, signal, policy });
    if (native) for (const row of store.listCases()) {
      if (policy.releaseFor(row)) store.requeueVerification(row.itemId, row.version, { reason: 'exact_policy_released' });
    }
    report('employee_lifecycle_inventory_ready', { files });
    await createEmployeeLifecycle({
      store, config, graph, policy, native, filingNative: filing(), renewalNative: filing(), signal, report,
      admissions: { intake: admission(), staging: admission(), ai: admission() },
    }).run();
    const counts = {};
    for (const row of store.listCases()) counts[row.stage] = (counts[row.stage] ?? 0) + 1;
    report('employee_lifecycle_checkpoint', { counts });
  } finally {
    store.close();
  }
}
