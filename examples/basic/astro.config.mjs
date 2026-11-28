import { defineConfig } from 'astro/config';
import scribble from '@hermannbjorgvin/scribble';
import { renderer } from './src/lib/renderer.mjs';

export default defineConfig({
  integrations: [scribble({
    posts: 'content/posts',
    route: '/posts/[slug]/',
    body: 'article',
    fields: [{ name: 'title', selector: 'h1', format: 'plain' }],
    render: (source, context) => renderer.renderContent(source, context).html,
  })],
});
