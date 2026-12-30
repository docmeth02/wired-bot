import type { BotPlugin } from "../plugin.ts";

const MAX_EXPRESSION_LENGTH = 200;
const MAX_DICE_COUNT = 100;
const MAX_DICE_SIDES = 1000;

type Token =
  | { kind: "number"; value: number }
  | { kind: "dice"; count: number; sides: number }
  | { kind: "op"; value: string };

interface Evaluation {
  value: number;
  rolls: number[];
}

function tokenize(input: string): Token[] {
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new Error(`Expression is too long (max ${MAX_EXPRESSION_LENGTH} characters)`);
  }
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const char = input[index]!;
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if ("+-*/%()".includes(char)) {
      tokens.push({ kind: "op", value: char });
      index++;
      continue;
    }
    const rest = input.slice(index);
    const dice = /^(\d*)[dD](\d+)/.exec(rest);
    if (dice) {
      const count = dice[1] ? Number(dice[1]) : 1;
      const sides = Number(dice[2]);
      if (!Number.isInteger(count) || count < 1 || count > MAX_DICE_COUNT) {
        throw new Error(`Dice count must be between 1 and ${MAX_DICE_COUNT}`);
      }
      if (!Number.isInteger(sides) || sides < 1 || sides > MAX_DICE_SIDES) {
        throw new Error(`Dice sides must be between 1 and ${MAX_DICE_SIDES}`);
      }
      tokens.push({ kind: "dice", count, sides });
      index += dice[0].length;
      continue;
    }
    const number = /^\d+(?:\.\d+)?/.exec(rest);
    if (number) {
      const value = Number(number[0]);
      if (!Number.isFinite(value)) throw new Error("Number is out of range");
      tokens.push({ kind: "number", value });
      index += number[0].length;
      continue;
    }
    throw new Error(`Unexpected character "${char}"`);
  }
  return tokens;
}

class ExpressionParser {
  private readonly tokens: Token[];
  private readonly allowDice: boolean;
  private index = 0;
  readonly rolls: number[] = [];

  constructor(tokens: Token[], allowDice: boolean) {
    this.tokens = tokens;
    this.allowDice = allowDice;
  }

  parse(): number {
    if (this.tokens.length === 0) throw new Error("Expression is empty");
    const value = this.parseAdditive();
    if (this.index < this.tokens.length) {
      const token = this.tokens[this.index]!;
      throw new Error(`Unexpected token ${token.kind === "op" ? `"${token.value}"` : token.kind}`);
    }
    if (!Number.isFinite(value)) throw new Error("Result is not finite");
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private isOp(value: string): boolean {
    const token = this.peek();
    return token?.kind === "op" && token.value === value;
  }

  private parseAdditive(): number {
    let value = this.parseMultiplicative();
    for (;;) {
      if (this.isOp("+")) {
        this.index++;
        value += this.parseMultiplicative();
      } else if (this.isOp("-")) {
        this.index++;
        value -= this.parseMultiplicative();
      } else {
        return value;
      }
    }
  }

  private parseMultiplicative(): number {
    let value = this.parseUnary();
    for (;;) {
      if (this.isOp("*")) {
        this.index++;
        value *= this.parseUnary();
      } else if (this.isOp("/")) {
        this.index++;
        const divisor = this.parseUnary();
        if (divisor === 0) throw new Error("Division by zero");
        value /= divisor;
      } else if (this.isOp("%")) {
        this.index++;
        const divisor = this.parseUnary();
        if (divisor === 0) throw new Error("Division by zero");
        value %= divisor;
      } else {
        return value;
      }
    }
  }

  private parseUnary(): number {
    if (this.isOp("+")) {
      this.index++;
      return this.parseUnary();
    }
    if (this.isOp("-")) {
      this.index++;
      return -this.parseUnary();
    }
    return this.parsePrimary();
  }

  private parsePrimary(): number {
    const token = this.tokens[this.index];
    if (!token) throw new Error("Unexpected end of expression");
    if (token.kind === "number") {
      this.index++;
      return token.value;
    }
    if (token.kind === "dice") {
      if (!this.allowDice) throw new Error("Dice are only allowed with !roll");
      this.index++;
      let total = 0;
      for (let count = 0; count < token.count; count++) {
        const roll = 1 + Math.floor(Math.random() * token.sides);
        this.rolls.push(roll);
        total += roll;
      }
      return total;
    }
    if (token.kind === "op" && token.value === "(") {
      this.index++;
      const value = this.parseAdditive();
      if (!this.isOp(")")) throw new Error("Missing closing parenthesis");
      this.index++;
      return value;
    }
    throw new Error(token.kind === "op" ? `Unexpected "${token.value}"` : "Unexpected token");
  }
}

function formatNumber(value: number): string {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return String(rounded);
}

function evaluate(expression: string, allowDice: boolean): Evaluation {
  const tokens = tokenize(expression);
  const parser = new ExpressionParser(tokens, allowDice);
  const value = parser.parse();
  return { value, rolls: parser.rolls };
}

const dicePlugin: BotPlugin = {
  name: "dice",
  version: "1.0.0",
  description: "Rolls dice (2d6+3) and evaluates safe arithmetic expressions.",
  setup(context) {
    context.command(
      "roll",
      async ({ args }, event) => {
        const expression = args.trim();
        if (!expression) {
          await context.actions.reply(event, "Usage: !roll <dice expression>, e.g. !roll 2d6+3");
          return;
        }
        try {
          const result = evaluate(expression, true);
          if (result.rolls.length === 0) {
            await context.actions.reply(event, "No dice found. Use XdY notation like 2d6+3, or try !calc.");
            return;
          }
          const rolls = result.rolls.length > 100 ? `${result.rolls.slice(0, 100).join(", ")}…` : result.rolls.join(", ");
          await context.actions.reply(
            event,
            `🎲 ${expression} = ${formatNumber(result.value)} (rolled: ${rolls})`,
          );
        } catch (error) {
          await context.actions.reply(event, `Invalid dice expression: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      { description: "Roll dice, e.g. !roll 2d6+3." },
    );
    context.command(
      "calc",
      async ({ args }, event) => {
        const expression = args.trim();
        if (!expression) {
          await context.actions.reply(event, "Usage: !calc <expression>, e.g. !calc 2*(3+4)");
          return;
        }
        try {
          const result = evaluate(expression, false);
          await context.actions.reply(event, `${expression} = ${formatNumber(result.value)}`);
        } catch (error) {
          await context.actions.reply(event, `Invalid expression: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      { description: "Evaluate an arithmetic expression, e.g. !calc 2*(3+4)." },
    );
  },
};

export default dicePlugin;
