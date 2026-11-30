import React from 'react';
import { SiteShell, SiteLink } from './SiteShell';
import { FAQS, GST_NOTE, INCLUDED, STEPS, formatINR, paymentLinkFor } from './pricing';
import { usePackages } from './usePricing';

export function PricingPage() {
  // Admin-editable: Settings -> Packages overrides the shipped defaults.
  const packages = usePackages();
  return (
    <SiteShell page="pricing">
      <header className="nv-page-head">
        <h1 className="nv-caps nv-caps--xl" data-nv-lines="now">
          Packages
        </h1>
        <div className="nv-page-head__aside">
          <p className="nv-p" data-nv-lines="now" style={{ maxWidth: '24rem' }}>
            Fixed-scope 3D walkthrough packages for architects, builders and developers. One price per project - no
            seats, no software to install, nothing for your client to sign up for.
          </p>
          <p className="nv-eyebrow" style={{ maxWidth: '24rem' }}>
            {GST_NOTE}
          </p>
        </div>
      </header>

      <section className="nv-pricegrid" aria-label="Packages">
        {packages.map((pkg, i) => {
          const payLink = paymentLinkFor(pkg);
          const enquiryHref = `/contact?plan=${pkg.id}`;
          return (
            <article key={pkg.id} className={`nv-price${pkg.featured ? ' is-featured' : ''}`}>
              <p className="nv-eyebrow nv-price__num">
                <span>{String(i + 1).padStart(2, '0')}</span>
                {pkg.featured && <span className="nv-price__flag">Most chosen</span>}
              </p>
              <h2 className="nv-price__name">{pkg.name}</h2>
              <p className="nv-price__amount">
                {formatINR(pkg.price)}
                <span>per project</span>
              </p>
              <p className="nv-price__tag">{pkg.tagline}</p>
              <ul className="nv-price__list">
                {pkg.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
              <p className="nv-eyebrow nv-price__meta">
                {pkg.delivery} · {pkg.bestFor}
              </p>
              <div className="nv-price__cta">
                {payLink ? (
                  <>
                    <a
                      className="nv-btn nv-btn--red nv-arrow"
                      href={payLink}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Pay {formatINR(pkg.price)}
                    </a>
                    <SiteLink to={enquiryHref} className="nv-textbtn">
                      Ask a question first
                    </SiteLink>
                  </>
                ) : (
                  <>
                    <SiteLink to={enquiryHref} className="nv-btn nv-btn--red nv-arrow">
                      Book this package
                    </SiteLink>
                    <SiteLink to="/contact" className="nv-textbtn">
                      Ask a question first
                    </SiteLink>
                  </>
                )}
              </div>
            </article>
          );
        })}
      </section>

      <section className="nv-section" aria-labelledby="nv-included-title">
        <div className="nv-row">
          <div>
            <p className="nv-eyebrow" style={{ marginBottom: '1rem' }}>
              Included
            </p>
            <h2 id="nv-included-title" className="nv-caps" data-nv-lines>
              Every package
            </h2>
          </div>
          <p className="nv-p" data-nv-lines style={{ maxWidth: '22rem' }}>
            The same platform sits under all three packages - the difference is how much building, how many floors and
            how long we host it.
          </p>
        </div>
        <ul className="nv-incl">
          {INCLUDED.map((item, i) => (
            <li key={item.title}>
              <span className="nv-eyebrow nv-incl__num">{String(i + 1).padStart(2, '0')}</span>
              <p className="nv-incl__title">{item.title}</p>
              <p className="nv-incl__body">{item.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="nv-section nv-section--dark" aria-labelledby="nv-steps-title">
        <div className="nv-row">
          <div>
            <p className="nv-eyebrow" style={{ marginBottom: '1rem' }}>
              How it works
            </p>
            <h2 id="nv-steps-title" className="nv-caps" data-nv-lines>
              Four steps
            </h2>
          </div>
          <p className="nv-p" data-nv-lines style={{ maxWidth: '22rem' }}>
            From your model to a client presentation they can open on their own phone, usually inside a week.
          </p>
        </div>
        <ol className="nv-steps">
          {STEPS.map((step, i) => (
            <li key={step.title}>
              <span className="nv-steps__num">{String(i + 1).padStart(2, '0')}</span>
              <p className="nv-incl__title">{step.title}</p>
              <p className="nv-incl__body">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="nv-section" aria-labelledby="nv-faq-title">
        <div className="nv-row" style={{ marginBottom: '2.5rem' }}>
          <div>
            <p className="nv-eyebrow" style={{ marginBottom: '1rem' }}>
              Questions
            </p>
            <h2 id="nv-faq-title" className="nv-caps" data-nv-lines>
              Before you book
            </h2>
          </div>
        </div>
        <div className="nv-faq">
          {FAQS.map((faq) => (
            <details key={faq.q}>
              <summary>{faq.q}</summary>
              <p>{faq.a}</p>
            </details>
          ))}
        </div>
      </section>

      <section className="nv-section nv-section--ink" aria-labelledby="nv-pricing-cta">
        <div className="nv-row">
          <div>
            <p className="nv-eyebrow" style={{ color: 'var(--nv-red)', marginBottom: '1rem' }}>
              Next step
            </p>
            <h2 id="nv-pricing-cta" className="nv-caps" data-nv-lines>
              Send us one model
            </h2>
            <p className="nv-p" style={{ marginTop: '1.5rem', color: 'var(--nv-mist)', opacity: 0.8 }}>
              We will set up a private preview link for the model you send, before you commit to a package.
            </p>
          </div>
          <div className="nv-textbtn-row" style={{ alignItems: 'flex-end' }}>
            <SiteLink to="/contact" className="nv-btn nv-btn--red nv-arrow">
              Start a project
            </SiteLink>
            <a className="nv-btn nv-btn--ghost" href="mailto:info@navishstudioarchitect.com">
              Email the studio
            </a>
          </div>
        </div>
      </section>
    </SiteShell>
  );
}
