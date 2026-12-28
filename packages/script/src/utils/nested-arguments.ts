import ts from 'typescript'

import { CodeSurfaceTuning } from './tuning.js'

/** 从可确定的形参声明和实参字面量中找出实际缺失的嵌套字段，不推断动态值。 */
export function missingNestedArgumentFields(
  call: ts.CallExpression,
  signatures: readonly ts.SignatureDeclaration[],
  body: readonly ts.Statement[]
): string[] {
  let remaining: number = CodeSurfaceTuning.nestedArgumentNodes
  const types = new Map<string, ts.Statement[]>()
  for (const entry of body)
    if (ts.isInterfaceDeclaration(entry) || ts.isTypeAliasDeclaration(entry))
      types.set(entry.name.text, [...(types.get(entry.name.text) ?? []), entry])

  const key = (name: ts.PropertyName) =>
    ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
      ? name.text
      : undefined
  const fieldPath = (path: string, name: string) =>
    /^[a-zA-Z_$][\w$]*$/u.test(name)
      ? path
        ? `${path}.${name}`
        : name
      : `${path}[${JSON.stringify(name)}]`
  const common = (branches: string[][]) =>
    (branches[0] ?? []).filter((field) => branches.every((branch) => branch.includes(field)))

  const fields = (
    members: readonly ts.TypeElement[],
    value: ts.Expression,
    path: string,
    depth: number
  ): string[] => {
    if (!ts.isObjectLiteralExpression(value)) return []
    const supplied = new Map<string, Optional<ts.Expression>>()
    for (const property of value.properties) {
      if (!property.name || ts.isComputedPropertyName(property.name)) return []
      const name = key(property.name)
      if (name === undefined) return []
      supplied.set(name, ts.isPropertyAssignment(property) ? property.initializer : undefined)
    }
    return members.flatMap((member) => {
      if (!ts.isPropertySignature(member) || !member.type) return []
      const name = key(member.name)
      if (name === undefined) return []
      const next = fieldPath(path, name)
      if (!supplied.has(name)) return depth > 0 && !member.questionToken ? [next] : []
      return walk(member.type, supplied.get(name), next, depth + 1)
    })
  }
  const walkArray = (
    value: ts.Expression,
    item: (index: number) => Optional<ts.TypeNode>,
    path: string,
    depth: number
  ): string[] => {
    if (!ts.isArrayLiteralExpression(value)) return []
    const result: string[] = []
    for (const [index, element] of value.elements.entries()) {
      if (ts.isSpreadElement(element) || remaining <= 0) break
      result.push(...walk(item(index), element, `${path || 'input'}[${index}]`, depth + 1))
    }
    return result
  }
  const walk = (
    type: Optional<ts.TypeNode>,
    expression: Optional<ts.Expression>,
    path: string,
    depth: number
  ): string[] => {
    if (!type || !expression || --remaining < 0 || depth > CodeSurfaceTuning.nestedArgumentDepth)
      return []
    let value = expression
    while (ts.isParenthesizedExpression(value)) value = value.expression
    if (ts.isParenthesizedTypeNode(type)) return walk(type.type, value, path, depth)
    if (ts.isUnionTypeNode(type))
      return common(type.types.map((branch) => walk(branch, value, path, depth)))
    if (ts.isTypeLiteralNode(type)) return fields(type.members, value, path, depth)
    if (ts.isArrayTypeNode(type)) return walkArray(value, () => type.elementType, path, depth)
    if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
      return walk(type.type, value, path, depth)
    if (ts.isTupleTypeNode(type)) {
      const items = type.elements
      if (
        items.some(
          (item) => ts.isRestTypeNode(item) || (ts.isNamedTupleMember(item) && item.dotDotDotToken)
        )
      )
        return []
      return walkArray(
        value,
        (index) => {
          const item = items[index]
          return item && ts.isNamedTupleMember(item) ? item.type : item
        },
        path,
        depth
      )
    }
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return []
    const name = type.typeName.text
    const local = types.get(name)
    if (
      !local &&
      (name === 'Array' || name === 'ReadonlyArray') &&
      type.typeArguments?.length === 1
    )
      return walkArray(value, () => type.typeArguments![0], path, depth)
    if (local?.length !== 1 || type.typeArguments) return []
    const definition = local[0]
    if (
      definition &&
      ts.isInterfaceDeclaration(definition) &&
      !definition.typeParameters &&
      !definition.heritageClauses
    )
      return fields(definition.members, value, path, depth)
    if (definition && ts.isTypeAliasDeclaration(definition) && !definition.typeParameters)
      return walk(definition.type, value, path, depth)
    return []
  }

  return [
    ...new Set(
      common(
        signatures.map((declaration) => {
          if (declaration.typeParameters) return []
          const result: string[] = []
          for (const [index, argument] of call.arguments.entries()) {
            if (ts.isSpreadElement(argument) || remaining <= 0) break
            const parameter = declaration.parameters[index]
            if (
              !parameter ||
              parameter.dotDotDotToken ||
              (ts.isIdentifier(parameter.name) && parameter.name.text === 'this')
            )
              break
            result.push(...walk(parameter.type, argument, '', 0))
          }
          return result
        })
      )
    ),
  ]
}

/** 在原错误预算内展示完整字段路径，截断时不截断字段名。 */
export function nestedArgumentHint(paths: readonly string[], budget: number): string {
  const prefix = ' Missing required nested fields: '
  const fields: string[] = []
  let remaining = Math.min(budget, CodeSurfaceTuning.nestedArgumentChars) - prefix.length - 1
  for (const path of new Set(paths)) {
    const cost = path.length + (fields.length ? 2 : 0)
    if (cost > remaining) break
    fields.push(path)
    remaining -= cost
  }
  return fields.length ? prefix + fields.join(', ') + '.' : ''
}
