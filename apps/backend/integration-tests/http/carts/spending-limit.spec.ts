import { Modules } from "@medusajs/framework/utils";
import { medusaIntegrationTestRunner } from "@medusajs/test-utils";
import {
  adminHeaders,
  createAdminUser,
  createStoreUser,
} from "../../utils/admin";
import {
  cartSeeder,
  productSeeder,
  regionSeeder,
  salesChannelSeeder,
} from "../../utils/seeder";
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../utils/store";

jest.setTimeout(60 * 1000);

medusaIntegrationTestRunner({
  env: {
    JWT_SECRET: "supersecret",
  },
  testSuite: ({ api, getContainer }) => {
    let storeHeaders, product, salesChannel, region, customer, company;

    const createCart = async () => {
      const cart = await cartSeeder({
        api,
        storeHeaders,
        data: {
          region_id: region.id,
          sales_channel_id: salesChannel.id,
          items: [{ quantity: 1, variant_id: product.variants[0].id }],
        },
      });

      const {
        data: { payment_collection },
      } = await api.post(
        "/store/payment-collections",
        { cart_id: cart.id },
        storeHeaders
      );

      await api.post(
        `/store/payment-collections/${payment_collection.id}/payment-sessions`,
        { provider_id: "pp_system_default" },
        storeHeaders
      );

      return cart;
    };

    const completeCart = async (cartId: string) =>
      await api
        .post(`/store/carts/${cartId}/complete`, {}, storeHeaders)
        .catch((e) => e.response);

    const createOrder = async (data = {}) =>
      await getContainer()
        .resolve(Modules.ORDER)
        .createOrders({
          customer_id: customer.id,
          currency_code: "usd",
          items: [{ title: "Past item", quantity: 1, unit_price: 100 }],
          ...data,
        });

    const expectLimitExceeded = (response) => {
      expect(response.data.type).not.toEqual("order");
      expect(JSON.stringify(response.data)).toContain(
        "Cart total exceeds spending limit"
      );
    };

    beforeEach(async () => {
      const container = getContainer();
      await createAdminUser(adminHeaders, container);
      const publishableKey = await generatePublishableKey(container);
      storeHeaders = generateStoreHeaders({ publishableKey });
      const storeUser = await createStoreUser({ api, storeHeaders });
      customer = storeUser.customer;
      storeHeaders.headers["Authorization"] = `Bearer ${storeUser.token}`;

      region = await regionSeeder({
        api,
        adminHeaders,
        data: { countries: ["us"], payment_providers: ["pp_system_default"] },
      });
      salesChannel = await salesChannelSeeder({ api, adminHeaders, data: {} });
      product = await productSeeder({
        api,
        adminHeaders,
        data: { sales_channels: [{ id: salesChannel.id }] },
      });

      await api.post(
        `/admin/api-keys/${publishableKey.id}/sales-channels`,
        { add: [salesChannel.id] },
        adminHeaders
      );

      const companyResponse = await api.post(
        "/store/companies",
        {
          name: "Test Company",
          email: "test@company.com",
          phone: "1234567890",
          address: "123 Test St",
          city: "Test City",
          state: "Test State",
          zip: "12345",
          country: "Test Country",
          logo_url: "http://test.com/logo.png",
          currency_code: "usd",
          spending_limit_reset_frequency: "daily",
        },
        storeHeaders
      );
      company = companyResponse.data.companies[0];

      await api.post(
        `/store/companies/${company.id}/employees`,
        { customer_id: customer.id, spending_limit: 150, is_admin: true },
        storeHeaders
      );
    });

    describe("POST /store/carts/:id/complete", () => {
      it("blocks a cart that exceeds the limit together with past orders", async () => {
        const firstResponse = await completeCart((await createCart()).id);
        expect(firstResponse.data.type).toEqual("order");

        expectLimitExceeded(await completeCart((await createCart()).id));
      });

      it("returns the same order when a completed cart is retried", async () => {
        const cart = await createCart();
        const firstResponse = await completeCart(cart.id);
        const retryResponse = await completeCart(cart.id);

        expect(retryResponse.data.type).toEqual("order");
        expect(retryResponse.data.order.id).toEqual(
          firstResponse.data.order.id
        );
      });

      it("ignores canceled and draft orders", async () => {
        await createOrder({ status: "canceled" });
        await createOrder({ status: "draft", is_draft_order: true });

        const response = await completeCart((await createCart()).id);

        expect(response.data.type).toEqual("order");
      });

      it("ignores orders placed before the current period", async () => {
        const order = await createOrder();
        await getContainer()
          .resolve("__pg_connection__")("order")
          .where({ id: order.id })
          .update({ created_at: new Date(Date.now() - 48 * 60 * 60 * 1000) });

        const response = await completeCart((await createCart()).id);

        expect(response.data.type).toEqual("order");
      });
    });

    describe("GET /store/customers/me", () => {
      it("returns the fields the storefront's spending limit check uses", async () => {
        await createOrder();

        const {
          data: { customer: retrievedCustomer },
        } = await api.get(
          `/store/customers/me?fields=${encodeURIComponent(
            "*employee, +employee.company.spending_limit_reset_frequency, *orders"
          )}`,
          storeHeaders
        );

        expect(retrievedCustomer).toMatchObject({
          id: customer.id,
          email: customer.email,
          employee: {
            spending_limit: 150,
            company: {
              id: company.id,
              spending_limit_reset_frequency: "daily",
            },
          },
          orders: [
            {
              total: 100,
              status: "pending",
              created_at: expect.any(String),
            },
          ],
        });
      });
    });
  },
});
