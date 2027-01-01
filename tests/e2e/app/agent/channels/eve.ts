import { eveChannel } from "eve/channels/eve";

import { SLACK_USER_ID } from "../../../../../agent/lib/slack-ids";
import { slackAuth } from "../../../../../agent/lib/testing/session";

// Loopback fixture only. Admit multiple people to the same session like a shared
// Slack thread, so eve reaches the approval policy and hook, not its HTTP member gate.
export default eveChannel({
  auth: [
    (request) => {
      const token = process.env.E2E_TOKEN;
      if (
        !token ||
        request.headers.get("authorization") !== `Bearer ${token}`
      ) {
        return null;
      }
      const userId = request.headers.get("x-test-user");
      return userId && SLACK_USER_ID.test(userId)
        ? slackAuth({ userId })
        : null;
    },
  ],
  sessionAccess: () => true,
});
