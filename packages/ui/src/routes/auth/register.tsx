import { createRoute } from '@tanstack/react-router';

import { Login } from '@colanode/ui/components/auth/login';
import { Register } from '@colanode/ui/components/auth/register';
import { RegisterTab } from '@colanode/ui/components/auth/register-tab';
import { useAuth } from '@colanode/ui/contexts/auth';
import { authRoute } from '@colanode/ui/routes/auth';

// Where everybody uses the sign-in provider, there is nothing to fill in here.
const RegisterPage = () =>
  useAuth().server.attributes.signInProvider?.otherWays === false ? (
    <Login />
  ) : (
    <Register />
  );

export const registerRoute = createRoute({
  getParentRoute: () => authRoute,
  path: '/register',
  component: RegisterPage,
  context: () => {
    return {
      tab: <RegisterTab />,
    };
  },
});
