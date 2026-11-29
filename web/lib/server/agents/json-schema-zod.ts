import { z, type ZodTypeAny } from 'zod';

// The Agent SDK describes tool inputs with Zod, while every role tool is
// defined with JSON Schema. This converts the shapes the model needs to see
// (types, enums, required fields, descriptions). It is deliberately loose:
// the runtime still validates every call against the full JSON Schema,
// including lengths, bounds and additionalProperties.

type Schema = Record<string, unknown>;

const asSchema = (value: unknown): Schema => (value && typeof value === 'object' && !Array.isArray(value) ? value as Schema : {});

function union(parts: ZodTypeAny[]): ZodTypeAny {
  if (parts.length === 0) return z.any();
  if (parts.length === 1) return parts[0];
  return z.union(parts as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
}

function ofType(type: unknown, schema: Schema): ZodTypeAny {
  switch (type) {
    case 'string': return z.string();
    case 'integer': return z.number().int();
    case 'number': return z.number();
    case 'boolean': return z.boolean();
    case 'null': return z.null();
    case 'array': return z.array(schema.items ? zodFromJsonSchema(schema.items) : z.any());
    case 'object': return z.object(zodShape(schema)).passthrough();
    default: return z.any();
  }
}

export function zodFromJsonSchema(value: unknown): ZodTypeAny {
  const schema = asSchema(value);
  let result: ZodTypeAny;
  const options = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (options?.length) result = union(options.map(zodFromJsonSchema));
  else if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(item => typeof item === 'string')) result = z.enum(schema.enum as [string, ...string[]]);
  else if (Array.isArray(schema.enum) && schema.enum.length) result = union(schema.enum.map(item => z.literal(item as string | number | boolean)));
  else if ('const' in schema && ['string', 'number', 'boolean'].includes(typeof schema.const)) result = z.literal(schema.const as string | number | boolean);
  else result = union((Array.isArray(schema.type) ? schema.type : [schema.type]).map(type => ofType(type, schema)));
  return typeof schema.description === 'string' ? result.describe(schema.description) : result;
}

/** The raw shape (one Zod type per property) that the SDK's tool() expects for an object schema. */
export function zodShape(value: unknown): Record<string, ZodTypeAny> {
  const schema = asSchema(value);
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.fromEntries(Object.entries(asSchema(schema.properties)).map(([name, property]) => {
    const type = zodFromJsonSchema(property);
    return [name, required.has(name) ? type : type.optional()];
  }));
}
