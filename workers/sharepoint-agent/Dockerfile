FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d
WORKDIR /opt/sharepoint-agent
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node connection.mjs discovery.mjs dms-pilot.mjs continuous.mjs ledger.mjs worker.mjs ./
COPY --chown=node:node employee-lifecycle.mjs employee-lifecycle-admission.mjs employee-lifecycle-decision.mjs employee-lifecycle-native.mjs employee-lifecycle-policy.mjs employee-lifecycle-renewal.mjs employee-lifecycle-start.mjs employee-lifecycle-store.mjs ./
COPY --chown=node:node employee-lifecycle-credential.mjs employee-lifecycle-photo.mjs employee-lifecycle-profiles.mjs employee-lifecycle-readback.mjs employee-lifecycle-subject.mjs ./
COPY --chown=node:node dms-review-worker.mjs dms-four-worker.mjs dms-four-intake.mjs root-inventory.mjs ./
USER node
CMD ["node", "worker.mjs"]
