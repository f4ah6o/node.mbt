import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { Outlet, ServerRouter, data, redirect, useActionData, useLoaderData, useRouteError } from 'react-router';

const h = React.createElement;
function Page() { return h('main', null, h(Outlet)); }
function Result() {
  const { label, value } = useActionData() || useLoaderData();
  return h('article', null, h('h1', null, label), h('output', null, value));
}
function Failure() { return h('strong', null, 'status ' + useRouteError().status); }
function scale({ request, params }) {
  const by = Number(new URL(request.url).searchParams.get('by'));
  const value = Number(params.value);
  if (!Number.isFinite(value)) throw new Response('invalid', { status: 422 });
  return { label: '積', value: by * value };
}
async function message({ request }) {
  const { text, tags } = await request.json();
  return data({ label: text, value: tags.length }, { status: 201 });
}
const routes = {
  root: { id: 'root', path: '/', module: { default: Page, ErrorBoundary: Failure } },
  multiply: {
    id: 'multiply', path: 'scale/:value', parentId: 'root',
    module: { default: Result, loader: scale },
  },
  messages: {
    id: 'messages', path: 'messages', parentId: 'root',
    module: { default: Result, action: message, loader: () => ({ label: '空', value: 0 }) },
  },
  old: {
    id: 'old', path: 'old', parentId: 'root',
    module: { default: Page, loader: () => redirect('/scale/6?by=7', 301) },
  },
};
const assets = {
  entry: { imports: [], module: '/entry.js' }, routes: {}, version: '1', url: '/assets.json',
};
for (const [id, route] of Object.entries(routes)) {
  const { path, parentId, module } = route;
  assets.routes[id] = {
    id, path, parentId, module: '/' + id + '.js', imports: [], css: [],
    hasLoader: !!module.loader, hasAction: !!module.action, hasErrorBoundary: !!module.ErrorBoundary,
  };
}
async function render(request, status, headers, context) {
  const stream = await renderToReadableStream(h(ServerRouter, { context, url: request.url }));
  headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(stream, { status, headers });
}
export const build = {
  routes, assets, entry: { module: { default: render } },
  basename: '/', assetsBuildDirectory: 'build', publicPath: '/', ssr: true, isSpaMode: false,
  routeDiscovery: { mode: 'initial', manifestPath: '/__manifest' }, future: {}, prerender: [],
};
