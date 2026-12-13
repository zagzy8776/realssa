import mastheadLogo from '@/assets/realssa-masthead.webp';
import { Facebook, Twitter, Instagram, Youtube, Rss, MessageCircle, Send } from "lucide-react";
import { Link } from "react-router-dom";
import { Capacitor } from "@capacitor/core";

const Footer = () => {
  const isNative = Capacitor.isNativePlatform();

  const footerLinks = [
    ...(!isNative ? [{ href: "/download", label: "Get the App" }] : []),
    { href: "/about", label: "About Us" },
    { href: "/contact", label: "Contact" },
    { href: "/privacy", label: "Privacy Policy" },
    { href: "/terms", label: "Terms of Service" },
  ];

  const socialLinks = [
    { href: "https://www.facebook.com/RealSSANews", icon: Facebook, label: "Facebook" },
    { href: "https://x.com/realssanews", icon: Twitter, label: "X / Twitter" },
    { href: "https://www.instagram.com/realssanews/", icon: Instagram, label: "Instagram" },
    { href: "https://www.youtube.com/@RealSSANews", icon: Youtube, label: "YouTube" },
    { href: "https://realssanews.com.ng/rss/all.xml", icon: Rss, label: "RSS Feed" },
  ];

  return (
    <footer className="bg-card border-t border-border">
      <div className="container mx-auto px-4 py-12">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          {/* Logo & Description */}
          <div className="md:col-span-1">
            <div className="flex items-center gap-2 mb-3">
              <img src={mastheadLogo} alt="RealSSA Logo" className="h-8 w-auto" />
              <h3 className="font-display text-xl font-bold">
                <span className="text-foreground">Real</span>
                <span className="text-gradient-gold">SSA</span>
              </h3>
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Your premier news hub for Nigeria, Africa, and the World. Get live updates on politics, entertainment, tech startups, sports, and business.
            </p>
          </div>

          {/* Quick Links */}
          <div className="md:col-span-1">
            <h4 className="font-semibold text-foreground mb-4">Quick Links</h4>
            <ul className="space-y-2">
              {footerLinks.map((link) => (
                <li key={link.href}>
                  <Link
                    to={link.href}
                    className="text-sm text-muted-foreground hover:text-primary transition-colors"
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Social & Channel Links */}
          <div className="md:col-span-1">
            <h4 className="font-semibold text-foreground mb-4">Follow RealSSA Channels</h4>
            <div className="flex flex-col gap-2.5 mb-4">
              <a
                href="https://whatsapp.com/channel/0029VbDetsPGufIx3Totk938"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#25D366]/10 text-[#25D366] hover:bg-[#25D366]/20 border border-[#25D366]/30 text-xs font-semibold transition-all"
              >
                <MessageCircle size={16} />
                <span>Follow on WhatsApp Channel</span>
              </a>
              <a
                href="https://t.me/realssanews"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#0088cc]/10 text-[#0088cc] hover:bg-[#0088cc]/20 border border-[#0088cc]/30 text-xs font-semibold transition-all"
              >
                <Send size={16} />
                <span>Follow on Telegram Channel</span>
              </a>
            </div>
            <div className="flex gap-3">
              {socialLinks.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-9 h-9 flex items-center justify-center rounded-full bg-muted text-muted-foreground hover:bg-primary hover:text-primary-foreground transition-all duration-200"
                  aria-label={link.label}
                >
                  <link.icon size={16} />
                </a>
              ))}
            </div>
          </div>
        </div>

        {/* Visible source list — what RealSSA actually aggregates (below the fold) */}
        <div className="mt-10 border-t border-border pt-6">
          <h4 className="text-sm font-semibold text-foreground mb-3">Our sources</h4>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
            {[
              ['Premium Times', 'https://www.premiumtimesng.com'],
              ['Vanguard', 'https://www.vanguardngr.com'],
              ['The Guardian Nigeria', 'https://guardian.ng'],
              ['BBC', 'https://www.bbc.com'],
              ['Al Jazeera', 'https://www.aljazeera.com'],
              ['Complete Sports', 'https://www.completesports.com'],
              ['TechCabal', 'https://techcabal.com'],
              ['Techpoint Africa', 'https://techpoint.africa'],
              ['BellaNaija', 'https://www.bellanaija.com'],
              ['Cointelegraph', 'https://cointelegraph.com'],
              ['MySchoolGist', 'https://www.myschoolgist.com'],
              ['Skift', 'https://skift.com'],
            ].map(([name, href]) => (
              <li key={href}>
                <a href={href} target="_blank" rel="noopener noreferrer" className="hover:text-primary transition-colors">{name}</a>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            Plus 100+ more publishers via validated RSS — full list in our feeds registry.
          </p>
        </div>

        {/* Copyright */}
        <div className="mt-10 pt-6 border-t border-border text-center flex flex-col sm:flex-row items-center justify-between">
          <p className="text-sm text-muted-foreground">
            © {new Date().getFullYear()} RealSSA News. All rights reserved.
          </p>
          <p className="text-sm text-muted-foreground mt-2 sm:mt-0">
            Powered by the Pulse of Africa
          </p>
        </div>
      </div>
    </footer>
  );
};

export default Footer;
