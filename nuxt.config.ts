// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  ssr: true,

  site: {
    url: 'https://sunken.fyi',
    name: 'Kenneth Sun',
    trailingSlash: true,
  },

  devtools: {
    enabled: true,

    timeline: {
      enabled: true
    }
  },
  modules: [
    '@nuxt/content',
    "@nuxt/image",
    '@nuxtjs/color-mode',
    '@nuxtjs/sitemap',
    'nuxt-feedme',
    'nuxt-icon',
  ],

  feed: {
    sources: [
      {
        path: "/feed.xml",
        type: "rss2",
        cacheTime: 60 * 15,
      }
    ]
  },

  content: {
    markdown: {
      anchorLinks: false,
      remarkPlugins: {
        // 'remark-gfm': ,
        // 'remark-footnotes'; ,
      }
    },
    navigation: {
      fields: ['start', 'end', 'category'],
    }
  },

  vite: {
    css: {
      preprocessorOptions: {
        scss: {
          additionalData: '@use "~/assets/styles/avenir-white.css" as *;',
        }
      }
    }
  },

  // color mode configuration
  // https://color-mode.nuxtjs.org/
  colorMode: {
    preference: 'light',
    fallback: 'light',
    // New key so visitors who once picked dark mode don't keep it.
    storageKey: 'sunken-color-mode-light',
  },

  nitro: {
    prerender: {
      routes: ['/sitemap.xml', '/hotel'], // nothing links to /hotel, so it has to be listed
    }
  },
})
