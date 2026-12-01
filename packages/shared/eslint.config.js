import { guardopsEslint } from "@guardops/config/eslint";

/**
 * Spec §17: "Money: integer minor units end to end. A lint rule should catch float math in payroll code."
 * Inside money/ and payroll/ we ban the usual ways floats sneak in.
 */
const noFloatMoney = {
  files: ["src/money/**/*.ts", "src/payroll/**/*.ts"],
  rules: {
    "no-restricted-globals": [
      "error",
      { name: "parseFloat", message: "Money is integer minor units (bigint). Use parseMoney()." },
    ],
    "no-restricted-properties": [
      "error",
      { object: "Number", property: "parseFloat", message: "No floats in money code." },
      { object: "Math", property: "round", message: "Use divRoundHalfUp() on bigint." },
      { object: "Math", property: "floor", message: "Use bigint division." },
      { object: "Math", property: "ceil", message: "Use bigint division." },
    ],
    "no-restricted-syntax": [
      "error",
      {
        selector: "Literal[raw=/^\\d*\\.\\d+$/]",
        message: "Decimal literals are not allowed in money code — use bigint minor units.",
      },
      {
        selector: "CallExpression[callee.property.name='toFixed']",
        message: "toFixed() implies float math — format with formatMoney().",
      },
    ],
  },
};

export default [...guardopsEslint(), noFloatMoney];
