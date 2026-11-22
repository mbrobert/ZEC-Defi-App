/**
 * Test-only wallet (wagmi's own `mock` connector: no real chain interaction). Address matches
 * web/lib/demo.ts's DEMO_ACCOUNT ("obviously synthetic; not anyone's address"). This module is loaded ONLY
 * from the guarded branch in lib/wagmi.ts, so a production build does not bundle it.
 */
import { mock } from "wagmi/connectors";

export const E2E_MOCK_ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
export const e2eMockConnector = mock({ accounts: [E2E_MOCK_ACCOUNT], features: { defaultConnected: false } });
