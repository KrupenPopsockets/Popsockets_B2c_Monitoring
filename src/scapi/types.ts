// Subset of the SCAPI Orders API "Order" document (checkout/orders/v1).
// Field names come from Salesforce's commerce-sdk generated models.
// Custom attributes come back as c_* keys, hence the index signatures.

export type OrderStatus = 'created' | 'new' | 'completed' | 'cancelled' | 'failed';
export type ExportStatus = 'exported' | 'not_exported' | 'ready' | 'failed';
export type PaymentStatus = 'paid' | 'part_paid' | 'not_paid';
export type ShippingStatus = 'shipped' | 'part_shipped' | 'not_shipped';
export type ConfirmationStatus = 'confirmed' | 'not_confirmed';

export interface Address {
  address1?: string;
  address2?: string;
  city?: string;
  countryCode?: string;
  postalCode?: string;
  stateCode?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  [key: string]: unknown;
}

export interface PaymentInstrument {
  paymentInstrumentId?: string;
  paymentMethodId?: string;
  paymentCard?: { cardType?: string; [key: string]: unknown };
  paymentTransaction?: {
    amount?: number;
    transactionId?: string;
    authorizationStatus?: { code?: string; message?: string; status?: number };
    [key: string]: unknown;
  };
  fraudDecisions?: { preAuthorization?: string; postAuthorization?: string };
  [key: string]: unknown;
}

export interface Shipment {
  shipmentId: string;
  shipmentNo?: string;
  shippingAddress?: Address;
  shippingMethod?: { id?: string; [key: string]: unknown };
  shippingStatus?: string;
  trackingNumber?: string;
  [key: string]: unknown;
}

export interface Order {
  orderNo: string;
  siteId?: string;
  status?: OrderStatus;
  exportStatus?: ExportStatus;
  paymentStatus?: PaymentStatus;
  shippingStatus?: ShippingStatus;
  confirmationStatus?: ConfirmationStatus;
  externalOrderStatus?: string;
  creationDate?: string;
  placeDate?: string;
  lastModified?: string;
  channelType?: string;
  createdBy?: string;
  currency?: string;
  customerLocale?: string;
  orderTotal?: number;
  taxTotal?: number;
  customerInfo?: { email?: string; guest?: boolean; [key: string]: unknown };
  billingAddress?: Address;
  paymentInstruments?: PaymentInstrument[];
  productItems?: Array<{ productId: string; quantity?: number; [key: string]: unknown }>;
  shipments?: Shipment[];
  [key: string]: unknown;
}

export interface OrdersPage {
  data?: Order[];
  total?: number;
  limit?: number;
  offset?: number;
  [key: string]: unknown;
}
