// Typy podprojektů: popisek, ikona (public/img/project-types) a barva.
// Používají je Projekty (src/routes/projects.js) i malé logo podprojektu
// u úkolů, když podprojekt nemá e-shop (src/ukoly.js).

export const PROJECT_TYPES = {
  web:             { label: 'Web',                      icon: 'web.svg',             color: '#14E6E6' },
  eshop:           { label: 'Eshop',                     icon: 'eshop.svg',           color: '#0F7E89' },
  erp:             { label: 'ERP',                       icon: 'erp.svg',             color: '#3B82F6' },
  konzultace:      { label: 'Konzultace',                icon: 'konzultace.svg',      color: '#22C55E' },
  mobilni:         { label: 'Mobilní aplikace',          icon: 'mobilni.svg',         color: '#8A93A3' },
  design:          { label: 'Design',                    icon: 'design.svg',          color: '#EC4899' },
  marketing:       { label: 'Marketing & kampaně',       icon: 'marketing.svg',       color: '#F59E0B' },
  podpora:         { label: 'Podpora & údržba',          icon: 'podpora.svg',         color: '#EF4444' },
  integrace:       { label: 'Integrace & automatizace',  icon: 'integrace.svg',       color: '#6D28D9' },
  infrastruktura:  { label: 'Infrastruktura & hosting',  icon: 'infrastruktura.svg',  color: '#0A1626' },
};
