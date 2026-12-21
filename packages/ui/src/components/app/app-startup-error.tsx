import { StartupRetry } from '@colanode/ui/components/app/startup-retry';

export const AppStartupError = () => (
  <main
    role="alert"
    className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center"
  >
    <h1 className="text-xl font-semibold">Could not open Tsuzunowa</h1>
    <p>Your saved data is kept. Try opening the app again.</p>
    <StartupRetry />
  </main>
);
