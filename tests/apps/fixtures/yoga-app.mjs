import { createSchema, createYoga } from 'graphql-yoga';
let total = 6;
const schema = createSchema({
  typeDefs: `
    type Query {
      greeting(name: String!): String!
      total: Int!
      product(by: Int!): Int!
    }
    scalar Upload
    type Mutation { add(value: Int!): Int!, attachment(file: Upload!): String! }
    type Subscription { count(top: Int!): Int! }
  `,
  resolvers: {
    Query: {
      greeting: (_, { name }) => 'Hello, ' + name,
      total: () => total,
      async product(_, { by }) {
        await new Promise(setImmediate);
        return total * by;
      },
    },
    Mutation: {
      add(_, { value }) { return total += value; },
      async attachment(_, { file }) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        return [file.name, file.type, file.size, ...bytes].join(':');
      },
    },
    Subscription: {
      count: {
        async *subscribe(_, { top }) {
          for (let i = 1; i <= top; i++) {
            await new Promise(setImmediate);
            yield { count: i };
          }
        },
      },
    },
  },
});
export default createYoga({ schema, logging: false, graphiql: false, landingPage: false });
