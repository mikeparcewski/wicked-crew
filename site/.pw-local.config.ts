// Local-only wrapper (never committed): reuse an installed headless shell instead of downloading the pinned build.
import base from './playwright.config';
const exe = process.env.PW_EXE!;
export default { ...base, use: { ...(base as any).use, launchOptions: { executablePath: exe } },
  projects: ((base as any).projects || []).map((p: any) => ({ ...p, use: { ...p.use, launchOptions: { executablePath: exe } } })) };
