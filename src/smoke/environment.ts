// Set before importing the adapters. The development logger starts a worker under tsx.
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "error";
process.env.COURIER_LOG_FILE = "";
