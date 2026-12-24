import { LoginSuccessOutput, Mutation } from '@colanode/core';

export type FakerAccount = {
  name: string;
  email: string;
  password: string;
  /** Without one, the app draws the first letter of the name. */
  avatar?: string;
};

export type SeedWorkspace = {
  name: string;
  description: string;
  avatar?: string;
};

export type User = {
  login: LoginSuccessOutput;
  userId: string;
  mutations: Mutation[];
};
