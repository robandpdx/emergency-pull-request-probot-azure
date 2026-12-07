// app.js
import fs from 'node:fs';

const emergencyLabel = process.env.EMERGENCY_LABEL || 'emergency';

/**
 * @param {import('probot').Probot} app
 */
export default (app) => {
  //context.log.info("Yay! The app was loaded!");

  // Resolve this app's own bot login once per process via GitHub App self-introspection.
  // Used by isAuthorized to allowlist exactly the app's own bot (which legitimately
  // re-enters its own labeled event) while keeping every other bot subject to AUTHORIZED_TEAM.
  let cachedAppBotLogin;
  async function getAppBotLogin() {
    if (cachedAppBotLogin !== undefined) return cachedAppBotLogin;
    try {
      const appOctokit = await app.auth();
      const { data } = await appOctokit.rest.apps.getAuthenticated();
      cachedAppBotLogin = `${data.slug}[bot]`;
      app.log.info(`Detected app bot login: ${cachedAppBotLogin}`);
    } catch (e) {
      app.log.info(`Could not detect app bot login (${e.message}). The self-trigger label flow will be blocked by AUTHORIZED_TEAM.`);
    }
    return cachedAppBotLogin;
  }

  app.on("pull_request.labeled", async (context) => {
    let authorized = await isAuthorized(context, getAppBotLogin)
    if (context.payload.label.name == emergencyLabel 
        && context.payload.pull_request.merged == false  
        && authorized) {
      // emergency label exists and pull request is not merged, so do stuff...
      context.log.info(`${emergencyLabel} label detected`);

      let errorsArray = [];
      let newIssue

      // Approve PR, if configured to do so
      if (process.env.APPROVE_PR == 'true') {
        context.log.info(`Adding review to PR`);
        await context.octokit.rest.pulls.createReview({
          owner: context.payload.repository.owner.login,
          repo: context.payload.repository.name,
          pull_number: context.payload.pull_request.number,
          body: "Approved by emergency PR bot",
          event: "APPROVE"
        }).then(response => {
          context.log.info(`Review added`);
        }).catch(error => {
          context.log.info(`Error adding review: ${error}`);
          errorsArray.push(error);
        });
      }

      // Create issue, if configured to do so
      if (process.env.CREATE_ISSUE == 'true') {
        context.log.info(`Creating issue`);
        let assignees = {};
        if (typeof process.env.ISSUE_ASSIGNEES !== 'undefined' && process.env.ISSUE_ASSIGNEES != "") {
          let assigneesArray = process.env.ISSUE_ASSIGNEES.split(",");
          assignees = {"assignees": assigneesArray.map(s => s.trim())};
        }
        let issueBody = fs.readFileSync(process.env.ISSUE_BODY_FILE, 'utf8');
        issueBody = issueBody.replace('#',context.payload.pull_request.html_url);
        await context.octokit.rest.issues.create({
          owner: context.payload.repository.owner.login,
          repo: context.payload.repository.name,
          title: process.env.ISSUE_TITLE,
          body: issueBody,
          labels: [emergencyLabel],
          ...assignees
        }).then(response => {
          context.log.info(`Issue created`)
          newIssue = response.data.html_url;
        }).catch(error => {
          context.log.info(`Error creating issue: ${error}`)
          newIssue = 'Failed to create issue';
          errorsArray.push(error);
        });
      }

      // Merge PR, if configured to do so
      if (process.env.MERGE_PR == 'true') {
        context.log.info(`Merging PR`);
        let mergeMethod;
        if (context.payload.pull_request.base.repo.allow_merge_commit == true) {
          mergeMethod = 'merge';
        } else if (context.payload.pull_request.base.repo.allow_squash_merge == true) {
          mergeMethod = 'squash';
        } else {
          mergeMethod = 'rebase';
        }
        await context.octokit.rest.pulls.merge({
          owner: context.payload.repository.owner.login,
          repo: context.payload.repository.name,
          pull_number: context.payload.pull_request.number,
          merge_method: mergeMethod
        }).then(response => {
          context.log.info(`PR merged`);
        }).catch(error => {
          context.log.info(`Error merging PR: ${error}`);
          errorsArray.push(error);
        });
      }

      // Slack notify, if configured to do so
      if (process.env.SLACK_NOTIFY == 'true') {
        let slackMessage = fs.readFileSync(process.env.SLACK_MESSAGE_FILE, 'utf8');
        slackMessage = slackMessage.replace('#pr',context.payload.pull_request.html_url);
        if (typeof newIssue !== 'undefined' && newIssue != "") {
          slackMessage = slackMessage.replace('#i',newIssue);
        }
        slackMessage = slackMessage.replace('#l',emergencyLabel);
        const { WebClient, retryPolicies } = await import('@slack/web-api');
        
        // Read a token from the environment variables
        const token = process.env.SLACK_BOT_TOKEN;
        let retryConfig = retryPolicies.fiveRetriesInFiveMinutes;
        if (process.env.SLACK_RETYRY_CONFIG == '0') {
          retryConfig = {
            retries: 0
          };
        }
        // Initialize
        const web = new WebClient(token, {
          retryConfig: retryConfig,
          headers: {
            'User-Agent': 'MyApp/1.0'
          }
        });

        // Send message
        context.log.info("Sending slack message");
        await web.chat.postMessage({
          text: slackMessage,
          channel: process.env.SLACK_CHANNEL_ID
        }).then(response => {
          context.log.info(`Slack notification sent`);
        }).catch(error => {
          context.log.info(`Error sending slack notification: ${error}`);
          errorsArray.push(error);
        });
      }

      // Return errors, or true if no errors
      if (errorsArray.length > 0) {
        context.log.info(`Errors: ${errorsArray}`);
        throw errorsArray;
      } else {
        return true;
      }
    } else if (context.payload.label.name == emergencyLabel 
      && context.payload.pull_request.merged == false  
      && ! authorized) {
        await postUnauthorizedIssueComment(context)
        // remove emergency label
        await context.octokit.rest.issues.removeLabel({
          owner: context.payload.repository.owner.login,
          repo: context.payload.repository.name,
          issue_number: context.payload.pull_request.number,
          name: emergencyLabel
        })
      }
  });

  app.on("pull_request.unlabeled", async (context) => {
    if (context.payload.label.name == emergencyLabel 
        && process.env.EMERGENCY_LABEL_PERMANENT == 'true'
        && ! context.payload.sender.login.endsWith("[bot]")) {

      // emergencyLabel was removed and it should be permanent, so do stuff...
      context.log.info(`Reaplying ${emergencyLabel} label to PR: ${context.payload.pull_request.html_url}`);

      let errorsArray = [];

      // Add emergency label
      await context.octokit.rest.issues.addLabels({
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        issue_number: context.payload.pull_request.number,
        labels: [emergencyLabel]
      }).then(response => {
        context.log.info(`${emergencyLabel} label reapplied to PR: ${context.payload.pull_request.html_url}`);
      }).catch(error => {
        context.log.info(`Error reapplying ${emergencyLabel} label: ${error} to PR: ${context.payload.pull_request.html_url}`);
        errorsArray.push(error);
      });

      // Return errors, or true if no errors
      if (errorsArray.length > 0) {
        context.log.info(`Errors: ${errorsArray}`);
        throw errorsArray;
      } else {
        return true;
      }
    }
  });

  app.on("issues.unlabeled", async (context) => {
    if (context.payload.label.name == emergencyLabel
        && process.env.EMERGENCY_LABEL_PERMANENT == 'true' 
        && ! context.payload.sender.login.endsWith("[bot]")) {

      // emergencyLabel was removed and it should be permanent, so do stuff...
      context.log.info(`Reaplying ${emergencyLabel} label to PR: ${context.payload.issue.html_url}`);

      let errorsArray = [];

      // Add emergency label
      await context.octokit.rest.issues.addLabels({
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        issue_number: context.payload.issue.number,
        labels: [emergencyLabel]
      }).then(response => {
        context.log.info(`${emergencyLabel} label reapplied to PR: ${context.payload.issue.html_url}`);
      }).catch(error => {
        context.log.info(`Error reapplying ${emergencyLabel} label: ${error} to PR: ${context.payload.issue.html_url}`);
        errorsArray.push(error);
      });

      // Return errors, or true if no errors
      if (errorsArray.length > 0) {
        context.log.info(`Errors: ${errorsArray}`);
        throw errorsArray;
      } else {
        return true;
      }
    }
  });

  app.on("pull_request.opened", async (context) => {
    if (process.env.TRIGGER_STRING == undefined || process.env.TRIGGER_STRING == "") {
      context.log.info("No trigger string specified. Skipping auto-label check.");
      return;
    }
    let authorized = await isAuthorized(context, getAppBotLogin)
    if (context.payload.pull_request.body.toLocaleLowerCase().includes(process.env.TRIGGER_STRING) 
        && authorized) {

      // Found the trigger string, so add the emergency label to trigger the other stuff...
      let errorsArray = [];
      await context.octokit.rest.issues.addLabels({
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        issue_number: context.payload.pull_request.number,
        labels: [emergencyLabel]
      }).then(response => {
        context.log.info(`${emergencyLabel} label applied to PR: ${context.payload.pull_request.html_url}`);
      }).catch(error => {
        context.log.info(`Error applying ${emergencyLabel} label: ${error} to PR: ${context.payload.pull_request.html_url}`);
        errorsArray.push(error);
      });

      // Return errors, or true if no errors
      if (errorsArray.length > 0) {
        context.log.info(`Errors: ${errorsArray}`);
        throw errorsArray;
      } else {
        return true;
      }
    } else if (context.payload.pull_request.body.toLocaleLowerCase().includes(process.env.TRIGGER_STRING) 
    && ! authorized){
      await postUnauthorizedIssueComment(context)
    }
  });

  app.on("issue_comment.created", async (context) => {
    if (process.env.TRIGGER_STRING == undefined || process.env.TRIGGER_STRING == "") {
      context.log.info("No trigger string specified. Skipping auto-label check.");
      return;
    }
    let authorized = await isAuthorized(context, getAppBotLogin)
    if (context.payload.issue.pull_request 
        && context.payload.comment.body.toLocaleLowerCase().includes(process.env.TRIGGER_STRING) 
        && authorized) {

      // This is a comment on a PR and we found the trigger string, so add the emergency label to trigger the other stuff...
      let errorsArray = [];
      await context.octokit.rest.issues.addLabels({
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        issue_number: context.payload.issue.number,
        labels: [emergencyLabel]
      }).then(response => {
        context.log.info(`${emergencyLabel} label applied to PR: ${context.payload.issue.pull_request.html_url}`);
      }).catch(error => {
        context.log.info(`Error applying ${emergencyLabel} label: ${error} to PR: ${context.payload.issue.pull_request.html_url}`);
        errorsArray.push(error);
      });

      // Return errors, or true if no errors
      if (errorsArray.length > 0) {
        context.log.info(`Errors: ${errorsArray}`);
        throw errorsArray;
      } else {
        return true;
      }
    } else if (context.payload.issue.pull_request 
        && context.payload.comment.body.toLocaleLowerCase().includes(process.env.TRIGGER_STRING) 
        && ! authorized) {
          await postUnauthorizedIssueComment(context)
        }
  });
};

async function isAuthorized(context, getAppBotLogin) {
  let login = context.payload.sender.login;
  let org = context.payload.organization.login;
  let octokit = context.octokit;

  // check if process.env.AUTHORIZED_TEAM  is defined
  if (process.env.AUTHORIZED_TEAM == undefined || process.env.AUTHORIZED_TEAM == "") {
      context.log.info("No authorized team specified. Skipping authorization check.")
      return true;
  }
  // Only this app's own bot (which re-enters its own labeled event after applying
  // the emergency label) may bypass. Other bots fall through to the team check.
  if (login.endsWith("[bot]")) {
      const appBotLogin = await getAppBotLogin();
      if (appBotLogin && login === appBotLogin) {
          context.log.info(`App bot ${login} detected. Skipping authorization check.`)
          return true;
      }
  }
  context.log.info(`Checking if ${login} is a member of ${org}/${process.env.AUTHORIZED_TEAM} team`)
  try {
      let membership = await octokit.request(`GET /orgs/${org}/teams/${process.env.AUTHORIZED_TEAM}/memberships/${login}`, {
          org: org,
          team_slug: process.env.AUTHORIZED_TEAM,
          username: login
      })

      if (membership.data.state == 'active') {
          context.log.info( "Membership active")
          return true;
      } else {
          context.log.info( "Membership not active")
          return false;

      }
  } catch (error) {
      if (error.status == 404) {
        context.log.info("Membership not found")
        return false;
      } else {
        context.log.info(`error: ${error}`);
        context.log.info("Error checking membership. Check the ADMIN_OPS_ORG and ACTIONS_APPROVER_TEAM variables.")
        throw new Error("Error checking membership");
      }
  }
}

async function postUnauthorizedIssueComment(context) {
  // Comment on github issue that user is not authorized to apply the emergency label
  let errorsArray = [];
  let number = context.payload.issue ? context.payload.issue.number : context.payload.pull_request.number
  let url = context.payload.issue ? context.payload.issue.html_url : context.payload.pull_request.html_url
  await context.octokit.rest.issues.createComment({
    owner: context.payload.repository.owner.login,
    repo: context.payload.repository.name,
    issue_number: number,
    body: `@${context.payload.sender.login} is not authorized to apply the emergency label.`
  }).then(response => {
    context.log.info(`Commented on issue: ${url}`);
  }).catch(error => {
    context.log.info(`Error commenting on issue: ${error} to PR: ${url}`);
    errorsArray.push(error);
  });

  if (errorsArray.length > 0) {
    context.log.info(`Errors: ${errorsArray}`);
    throw errorsArray;
  } else {
    return true;
  }
}