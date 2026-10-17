import { DemoRequest, ContactMessage, PricingPlan, CreditPack, CreditConsumptionRule } from '@/types';

export const INITIAL_PRICING_PLANS: PricingPlan[] = [
  {
    id: 'starter',
    title: 'Starter Plan',
    monthlyPrice: '₹1,499',
    monthlyOriginalPrice: '₹1,899',
    annualPrice: '₹1,199',
    annualOriginalPrice: '₹1,499',
    subtitle: 'Essential automation & shared inbox tools for small support and sales teams starting out.',
    agentSeats: '2 Agents (AGENT role)',
    agentSeatsCount: 2,
    expansionCost: '₹499 / agent / month',
    expansionCostValue: 499,
    aiCredits: '500 AI Credits / mo',
    aiCreditsCount: 500,
    wabaAccounts: '1 Official WhatsApp Number',
    featuresHeader: 'Core Features Included',
    features: [
      'Live Shared Inbox with Real-Time Customer Chat',
      'Basic Keyword Auto-Responder Rules',
      '2 Active Visual Drag-and-Drop Chatbot Flows (ReactFlow)',
      'Product Catalog Management (Up to 20 Products)',
      'In-Chat Razorpay Payment Link Generator',
      'Dynamic CSV Broadcast Variable Mapper ({{1}}, {{2}}, {{3}})',
      'Sharp.js High-Performance Image Compression (WebP)'
    ],
    excludedFeatures: [
      'Gemini 1.5 Smart AI Assistant Copilot',
      'Round-Robin Multi-Agent Auto Assignment'
    ],
    active: true,
    highlight: false,
    cardColor: 'sky'
  },
  {
    id: 'pro',
    title: 'Pro Plan',
    monthlyPrice: '₹3,999',
    monthlyOriginalPrice: '₹4,999',
    annualPrice: '₹3,199',
    annualOriginalPrice: '₹3,999',
    subtitle: 'Autonomous AI copilot, unlimited chatbot flows & advanced SLA analytics to scale revenue.',
    agentSeats: '5 Agents (AGENT or ADMIN roles)',
    agentSeatsCount: 5,
    expansionCost: '₹399 / agent / month',
    expansionCostValue: 399,
    aiCredits: '2,500 AI Credits / mo',
    aiCreditsCount: 2500,
    wabaAccounts: '1 Official WhatsApp Number',
    featuresHeader: 'Everything in Starter, plus:',
    features: [
      'Gemini 1.5 AI Smart Copilot & Automated FAQ Assistant',
      'Autonomous E-Commerce Bot (Auto Product Lookup + Auto Razorpay Payment Link Dispatch)',
      'Multi-Agent Round-Robin Auto Assignment',
      'Agent SLA Performance Analytics & First Response Time (FRT) Leaderboard',
      'Unlimited Active Visual Chatbot Flows',
      'Unlimited Product Catalog Items',
      'Broadcast Campaign Analytics (Sent, Delivered, Read, Replied Attribution)',
      'Quick Reply Snippets (/ shortcut autocomplete)'
    ],
    active: true,
    highlight: true,
    badge: 'Most Popular',
    cardColor: 'emerald'
  },
  {
    id: 'enterprise',
    title: 'Enterprise Plan',
    monthlyPrice: '₹8,999',
    monthlyOriginalPrice: '₹11,249',
    annualPrice: '₹7,199',
    annualOriginalPrice: '₹8,999',
    subtitle: 'High-volume infrastructure with custom AI fine-tuning, webhook integrations & dedicated SLA.',
    agentSeats: '15 Agents included',
    agentSeatsCount: 15,
    expansionCost: '₹299 / agent / month',
    expansionCostValue: 299,
    aiCredits: '10,000 AI Credits / mo',
    aiCreditsCount: 10000,
    wabaAccounts: 'Up to 3 WhatsApp Numbers',
    featuresHeader: 'Everything in Pro, plus:',
    features: [
      'Dedicated Account Manager & Priority WhatsApp Support',
      'Custom AI Knowledgebase Fine-Tuning & Prompt Customization',
      'Webhook Workflows & Third-Party System Integration (Shopify/WooCommerce/Custom CRM)',
      'Advanced SLA Breach Escalation Alerts',
      '99.9% Uptime Service Level Agreement (SLA)'
    ],
    active: true,
    highlight: false,
    badge: 'Custom Scale',
    cardColor: 'purple'
  }
];

export const ADDON_CREDIT_PACKS: CreditPack[] = [
  {
    id: 'pack-1',
    price: '₹500',
    priceValue: 500,
    credits: '1,000 Credits',
    creditsCount: 1000,
    perCreditRate: '₹0.50 / credit'
  },
  {
    id: 'pack-2',
    price: '₹1,500',
    priceValue: 1500,
    credits: '3,500 Credits',
    creditsCount: 3500,
    perCreditRate: '₹0.42 / credit',
    highlight: true,
    badge: 'Best Value'
  },
  {
    id: 'pack-3',
    price: '₹3,500',
    priceValue: 3500,
    credits: '10,000 Credits',
    creditsCount: 10000,
    perCreditRate: '₹0.35 / credit'
  }
];

export const AI_CREDIT_CONSUMPTION_METRICS: CreditConsumptionRule[] = [
  {
    icon: 'Sparkles',
    title: 'AI Copilot Response',
    description: 'Generates real-time suggested response for agent in Live Shared Inbox',
    rate: '1 AI Credit'
  },
  {
    icon: 'Bot',
    title: 'AI Agent Action',
    description: 'Autonomous actions like product catalog lookup or payment link dispatch',
    rate: '1 AI Credit'
  },
  {
    icon: 'GitFork',
    title: 'AI Workflow Execution',
    description: 'Executes 1 complete automated interactive visual chatbot workflow run',
    rate: '1 AI Credit'
  },
  {
    icon: 'Sparkles',
    title: 'AI Content Generation',
    description: 'AI-powered response/action',
    rate: 'applicable AI Credit'
  }
];

export const WATI_FAQS = [
  {
    q: 'Is Wabtic an official WhatsApp API platform?',
    a: 'Yes. Wabtic is built around the official Meta WhatsApp Business Platform and is designed for policy-compliant business messaging, automation and customer communication.'
  },
  {
    q: 'How is Wabtic different from WATI?',
    a: 'Wabtic combines official WhatsApp Business Platform connectivity, Shared Inbox, visual workflows, automation, AI tools, analytics and integrations in one platform with a simple and transparent pricing structure. Wabtic is designed to give businesses separate AI and Messaging Credit systems with clear usage-based pricing and without unnecessary platform complexity.'
  },
  {
    q: 'Do I pay separately for WhatsApp messaging and AI?',
    a: 'Yes. Wabtic uses two completely separate credit systems. AI Credits are used for AI-powered features. Messaging Credits are used exclusively for eligible WhatsApp messaging. AI Credits cannot be used for messaging, and Messaging Credits cannot be used for AI features.'
  },
  {
    q: 'What are AI Credits and Messaging Credits?',
    a: 'AI Credits are usage units for Wabtic\'s AI-powered features (like Copilots and Workflows). Messaging Credits are separate usage units for eligible WhatsApp messaging, and usage depends on message category, recipient country, and Meta pricing.'
  },
  {
    q: 'Are there any hidden charges?',
    a: 'Wabtic clearly displays applicable subscription plans, credit requirements and additional usage charges. Customers can review the applicable plan, credit pricing and messaging requirements before making a purchase.'
  },
  {
    q: 'What happens if I run out of credits?',
    a: 'Your core platform and manual agent functionality continue according to your subscription plan. New chargeable WhatsApp messaging requires sufficient Messaging Credits, and AI features require AI Credits. You can purchase additional credits whenever required.'
  },
  {
    q: 'Do unused AI or Messaging Credits expire?',
    a: 'Unused credits may remain available for future eligible Wabtic services while the customer\'s account remains active and in good standing, subject to any validity rules displayed at the time of purchase. Unused credits are not refundable.'
  },
  {
    q: 'Can I connect my existing WhatsApp Business number?',
    a: 'Eligible WhatsApp Business numbers may be connected depending on Meta\'s requirements and the customer\'s current WhatsApp Business setup. Wabtic provides the applicable onboarding flow for connecting WhatsApp Business Platform services.'
  },
  {
    q: 'How quickly is my account activated after payment?',
    a: 'Subscription and applicable credit allocations are normally activated automatically after successful payment confirmation. WhatsApp Business Platform onboarding, verification or approval may require additional steps depending on the customer\'s Meta account and Meta\'s requirements.'
  }
];


export const INITIAL_DEMO_REQUESTS: DemoRequest[] = [
  {
    id: 'lead-101',
    name: 'Sarah Jenkins',
    company: 'Apex Retail Commerce',
    email: 'sarah.j@apexretail.io',
    phone: '+1 (555) 234-5678',
    industry: 'E-commerce',
    messageVolume: '50k-250k',
    requirements: 'Looking for WhatsApp Marketing, Bulk Message Sending, and AI Automation Reply Bots.',
    status: 'New',
    createdAt: '2026-08-04T14:30:00.000Z'
  }
];

export const INITIAL_CONTACT_MESSAGES: ContactMessage[] = [
  {
    id: 'msg-201',
    name: 'David Miller',
    email: 'david.m@techstart.io',
    phone: '+1 (555) 444-3322',
    message: 'Hello! I would like to know more about Wabtic AI automation reply bots and campaign scheduling.',
    resolved: false,
    createdAt: '2026-08-04T12:00:00.000Z'
  }
];


