import { app } from '@azure/functions';
import adapter from "@probot/adapter-azure-functions";
const {
  createAzureFunctionV4,
  createProbot,
  ProbotOctokit,
} = adapter;
import probotapp from "../app.js";

// Pin the GitHub REST API version on every request so we don't fall back to
// the default (2022-11-28), which is scheduled to be retired on 2028-03-10
// and triggers `[@octokit/request] ... is deprecated` warnings on every call.
const PinnedApiVersionOctokit = ProbotOctokit.defaults({
  userAgent: "emergency-pull-request-probot-azure",
  request: {
    headers: {
      "X-GitHub-Api-Version": "2026-03-10",
    },
  },
});

app.http('ProbotFunction', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: createAzureFunctionV4(probotapp, {
      probot: createProbot({
        overrides: {
          Octokit: PinnedApiVersionOctokit,
        },
      }),
    }),
});
