import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const configDir = import.meta.dirname;
const realNextEslintPkg = fs.realpathSync(
  path.join(configDir, "node_modules/eslint-config-next/package.json")
);
const req = createRequire(realNextEslintPkg);

const nextPlugin = req("@next/eslint-plugin-next");
const tsPlugin = req("@typescript-eslint/eslint-plugin");
const reactPlugin = req("eslint-plugin-react");
const reactHooks = req("eslint-plugin-react-hooks");
const jsxA11y = req("eslint-plugin-jsx-a11y");

const tsRecommended = Array.isArray(tsPlugin.configs["flat/recommended"])
  ? tsPlugin.configs["flat/recommended"]
  : [tsPlugin.configs["flat/recommended"]];

const reactHooksRules =
  reactHooks.configs?.["recommended-latest"]?.rules ??
  reactHooks.configs?.recommended?.rules ?? {
    "react-hooks/rules-of-hooks": "error",
    "react-hooks/exhaustive-deps": "warn",
  };

const eslintConfig = [
  {
    ignores: [
      ".next/**",
      ".next-dev/**",
      "node_modules/**",
      "scripts/**",
      "src/data/**",
      "next-env.d.ts",
    ],
  },
  ...tsRecommended,
  reactPlugin.configs.flat.recommended,
  reactPlugin.configs.flat["jsx-runtime"],
  nextPlugin.flatConfig.coreWebVitals,
  {
    files: ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"],
    plugins: {
      "react-hooks": reactHooks,
      "jsx-a11y": jsxA11y,
    },
    settings: {
      react: {
        version: "detect",
      },
    },
    rules: {
      ...reactHooksRules,
      "react/no-unknown-property": "off",
      "react/react-in-jsx-scope": "off",
      "react/prop-types": "off",
      "react/jsx-no-target-blank": "off",
      "jsx-a11y/alt-text": [
        "warn",
        {
          elements: ["img"],
          img: ["Image"],
        },
      ],
      "jsx-a11y/aria-props": "warn",
      "jsx-a11y/aria-proptypes": "warn",
      "jsx-a11y/aria-unsupported-elements": "warn",
      "jsx-a11y/role-has-required-aria-props": "warn",
      "jsx-a11y/role-supports-aria-props": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
];

export default eslintConfig;
