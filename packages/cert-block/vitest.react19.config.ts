import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * 2.1.5 (2.1.6: and the AI-readability gate): the tests that must hold on BOTH Reacts, run again on React 19.3.1 (`use`; the package develops on React 18,
 * which has none). React 19 comes from the private workspace package `cert-block-react19`, so its react-dom loads its
 * own React 19 (an npm alias in this package would hand react-dom 19 the dev React 18 as its peer). `pnpm test` runs
 * this after the React 18 run.
 */
const react19 = fileURLToPath(new URL('../cert-block-react19/node_modules', import.meta.url))

export default defineConfig({
	resolve: {
		alias: [
			{ find: /^react-dom(\/.*)?$/, replacement: `${react19}/react-dom$1` },
			{ find: /^react(\/.*)?$/, replacement: `${react19}/react$1` },
		],
	},
	test: {
		environment: 'node',
		include: [
			'src/builder/__tests__/shared-read-age-limit.test.tsx',
			// 2.1.6: the AI-readability gate on the server's output, and the browser's hydration of that output.
			'src/builder/__tests__/ai-readable-gate.test.tsx',
			'src/builder/__tests__/ai-readable-hydrate.test.tsx',
		],
	},
})
