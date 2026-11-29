describe('demo seed', () => {
  it('refuses production before constructing the database client', async () => {
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const createClient = jest.fn(() => {
      throw new Error('Demo seed attempted to construct a database client');
    });
    jest.doMock('@prisma/client', () => ({ PrismaClient: createClient }));

    try {
      await expect(import('../prisma/seed')).rejects.toThrow('Demo seed is disabled in production');
      expect(createClient).not.toHaveBeenCalled();
    } finally {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
      jest.dontMock('@prisma/client');
    }
  });
});
