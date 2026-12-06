/** access strings (English): the signed-out gate and the Gmail/Calendar connect onboarding. */
export const access = {
  footer: { privacy: "Privacy", terms: "Terms", googleData: "Google data" },
  gate: {
    tagline: "Decisions, not email.",
    signIn: "Sign in to continue.",
    continueWithGoogle: "Continue with Google",
    full: "Xaviour Early Access is currently full. We’re opening more places soon.",
    denied: "Early Access is invite-only. That Google account is not on the invite list.",
    error: "Sign-in did not complete. Please try again.",
    limited: "Early Access — a limited number of places.",
    request: "Request early access",
    // Open beta (25 Nov 2026): shown instead of `limited` and `request` when sign-up no longer needs an invitation.
    greeting: "Hello.",
    open: "Open beta: new accounts are welcome.",
    fullOpen: "The beta is full right now. We’re opening more places soon.",
  },
  // Google-verification copy: every claim here is backed by the implementation — change wording only with the code.
  connect: {
    titleConnect: "Connect Gmail & Calendar",
    titleReconnect: "Reconnect Gmail & Calendar",
    introConnect: "Xaviour uses Gmail and Calendar to understand what needs your attention, prepare drafts, organise communication and help you act.",
    introReconnect: "Xaviour can no longer reach your Gmail and Calendar — the connection was disconnected or revoked. Approve access again to continue.",
    canUseTitle: "WHAT XAVIOUR CAN USE",
    canUse: [
      "Gmail messages and metadata needed to understand conversations",
      "Calendar events and availability",
      "Gmail actions such as drafts, labels and sending — when you approve them",
      "Calendar actions — when you explicitly approve them",
    ],
    handledTitle: "HOW YOUR DATA IS HANDLED",
    handled: [
      "Google access is stored securely on Xaviour’s servers; refresh tokens are encrypted",
      "Xaviour does not sell your data",
      "Raw email content is not retained beyond what a feature needs",
      "AI models never receive your Google credentials",
      "Consequential actions — like sending an email — require your confirmation",
    ],
    controlsTitle: "YOUR CONTROLS",
    controls: [
      "Disconnect Google from Xaviour at any time",
      "Revoke access from your Google Account settings",
      "Xaviour keeps an audit trail of actions it performs",
    ],
    error: "That connection did not complete. Nothing was stored — please try again.",
    limitedUse:
      "Xaviour’s use of Google data adheres to the Google API Services User Data Policy, including its Limited Use requirements — never sold, never used for advertising or to train generalised AI models.",
    howGoogleData: "How Xaviour uses Google data",
    signOut: "Sign out",
  },
};
