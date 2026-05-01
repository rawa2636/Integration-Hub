import { Router, type IRouter } from "express";
import healthRouter from "./health";
import harvestRouter from "./harvest";
import modelsRouter from "./models";
import runsRouter from "./runs";
import statsRouter from "./stats";
import routerRouter from "./router";
import traderRouter from "./trader";

const router: IRouter = Router();

router.use(healthRouter);
router.use(harvestRouter);
router.use(modelsRouter);
router.use(runsRouter);
router.use(statsRouter);
router.use(routerRouter);
router.use(traderRouter);

export default router;
