/**
 * Lines up the `=` of consecutive one-line declarations and assignments:
 *
 *   const name    = "fox";
 *   const version = 2;
 *
 * A group is a run of statements on consecutive lines in the same block, all declarations
 * (`const`, `let`) or all plain assignments. Groups whose names differ too much in length are
 * left alone, since a wide gap is harder to read than no alignment.
 */

const MAX_GAP = 24;

/** The `=` token of a statement we can align, or undefined. */
function equalsToken(source, statement) {
  if (statement.loc.start.line !== statement.loc.end.line) {
    return undefined;
  }

  if (statement.type === "VariableDeclaration") {
    if (statement.declarations.length !== 1) {
      return undefined;
    }

    const [declarator] = statement.declarations;

    if (!declarator.init) {
      return undefined;
    }

    const token = source.getTokenBefore(declarator.init);

    return token?.value === "=" ? token : undefined;
  }

  if (statement.type === "ExpressionStatement" && statement.expression.type === "AssignmentExpression") {
    const { left, right, operator } = statement.expression;

    if (operator !== "=") {
      return undefined;
    }

    return source.getFirstTokenBetween(left, right, (t) => t.value === "=") ?? undefined;
  }

  return undefined;
}

function kindOf(statement) {
  return statement.type === "VariableDeclaration" ? "declaration" : "assignment";
}

export default {
  meta: {
    type:     "layout",
    fixable:  "whitespace",
    docs:     { description: "Align `=` in consecutive one-line declarations and assignments" },
    messages: { align: "Align this `=` with the statements around it." },
    schema:   [],
  },

  create(context) {
    const source = context.sourceCode;

    function checkGroup(group) {
      if (group.length < 2) {
        return;
      }

      const ends    = group.map(({ eq }) => source.getTokenBefore(eq).loc.end.column);
      const longest = Math.max(...ends);
      const target  = longest + 1;

      if (longest - Math.min(...ends) > MAX_GAP) {
        return;
      }

      group.forEach(({ eq }) => {
        if (eq.loc.start.column === target) {
          return;
        }

        const before = source.getTokenBefore(eq);
        const spaces = " ".repeat(target - before.loc.end.column);

        context.report({
          loc:       eq.loc,
          messageId: "align",
          fix:       (fixer) => fixer.replaceTextRange([before.range[1], eq.range[0]], spaces),
        });
      });
    }

    function checkBody(statements) {
      let group = [];

      for (const statement of statements) {
        const eq       = equalsToken(source, statement);
        const previous = group[group.length - 1];

        const joins =
          eq &&
          previous &&
          kindOf(previous.statement) === kindOf(statement) &&
          statement.loc.start.line === previous.statement.loc.end.line + 1 &&
          statement.loc.start.column === previous.statement.loc.start.column;

        if (!joins) {
          checkGroup(group);
          group = [];
        }

        if (eq) {
          group.push({ statement, eq });
        }
      }

      checkGroup(group);
    }

    return {
      Program:        (node) => checkBody(node.body),
      BlockStatement: (node) => checkBody(node.body),
      StaticBlock:    (node) => checkBody(node.body),
      SwitchCase:     (node) => checkBody(node.consequent),
    };
  },
};
