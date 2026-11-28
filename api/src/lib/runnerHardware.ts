export const runnerCpus = ['amd-x64', 'intel-x64', 'arm64', 'apple-silicon'] as const;
export const runnerGpus = ['none', 'rocm', 'nvidia', 'apple-silicon'] as const;

export type RunnerHardware = {
  cpu: (typeof runnerCpus)[number];
  gpu: (typeof runnerGpus)[number];
};
