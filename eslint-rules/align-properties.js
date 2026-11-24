/**
 * Lines up the values of consecutive one-line object properties:
 *
 *   const theme = {
 *     fox:    "#e8743b",
 *     accent: "#5fafd7",
 *   };
 *
 * Properties whose value spans several lines end a group, so a nested object never pushes its
 * neighbours far to the right. Groups with very different key lengths are left alone.
 */

const MAX_GAP = 24;

/** The `:` of a property we can align, or undefined. */
function colonToken(source, property) {
  if (property.type !== "Property" || property.shorthand || property.method || property.kind !== "init") {
    return undefined;
  }

  if (property.loc.start.line !== property.loc.end.line) {
    return undefined;
  }

  const token = source.getTokenBefore(property.value);

  return token?.value === ":" ? token : undefined;
}

export default {
  meta: {
    type:     "layout",
    fixable:  "whitespace",
    docs:     { description: "Align values in consecutive one-line object properties" },
    messages: { align: "Align this value with the properties around it." },
    schema:   [],
  },

  create(context) {
    const source = context.sourceCode;

    function checkGroup(group) {
      if (group.length < 2) {
        return;
      }

      const ends    = group.map(({ colon }) => colon.loc.end.column);
      const longest = Math.max(...ends);
      const target  = longest + 1;

      if (longest - Math.min(...ends) > MAX_GAP) {
        return;
      }

      group.forEach(({ colon, property }) => {
        if (property.value.loc.start.column === target) {
          return;
        }

        context.report({
          loc:       property.value.loc,
          messageId: "align",
          fix: (fixer) =>
            fixer.replaceTextRange(
              [colon.range[1], property.value.range[0]],
              " ".repeat(target - colon.loc.end.column),
            ),
        });
      });
    }

    return {
      ObjectExpression(node) {
        let group = [];

        for (const property of node.properties) {
          const colon    = colonToken(source, property);
          const previous = group[group.length - 1];

          const joins =
            colon &&
            previous &&
            property.loc.start.line === previous.property.loc.end.line + 1 &&
            property.loc.start.column === previous.property.loc.start.column;

          if (!joins) {
            checkGroup(group);
            group = [];
          }

          if (colon) {
            group.push({ property, colon });
          }
        }

        checkGroup(group);
      },
    };
  },
};
