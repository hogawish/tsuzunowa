// Answers in place of Google's sign-in script, which this app does not load.
window.google = {
  accounts: {
    oauth2: {
      initCodeClient: () => ({
        requestCode: () =>
          alert(
            'Signing in with Google does not work in this app yet. Sign in with your email and password, or open Tsuzunowa in a browser.'
          ),
      }),
    },
  },
};
